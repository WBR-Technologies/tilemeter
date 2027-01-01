import Foundation

/// Node binds a free loopback port before it reports readiness. The private pipe
/// also lets the helper terminate automatically when the menu bar app exits.
final class LocalServer {
    let session = UUID().uuidString
    private var process: Process?
    private var input: Pipe?
    private(set) var url: URL?
    var running: Bool { process?.isRunning == true }

    func start(completion: @escaping (URL?) -> Void) {
        stop()
        let bundle = Bundle.main
        guard let resources = bundle.resourceURL else { completion(nil); return }
        let task = Process()
        let output = Pipe()
        let input = Pipe()
        task.executableURL = bundle.bundleURL.appendingPathComponent("Contents/Helpers/node")
        task.arguments = [resources.appendingPathComponent("web/server.mjs").path]
        var environment = ProcessInfo.processInfo.environment
        environment["PORT"] = "0"
        environment["TILEMETER_SESSION"] = session
        environment["TILEMETER_VERSION"] = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        // Where the last readings are kept between launches. The smoke test points this at a temporary file.
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        environment["TILEMETER_READINGS"] = environment["TILEMETER_READINGS"]
            ?? caches.appendingPathComponent(bundle.bundleIdentifier ?? "Tilemeter").appendingPathComponent("readings.json").path
        task.environment = environment
        task.standardInput = input
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        do {
            try task.run()
        } catch {
            completion(nil)
            return
        }
        self.input = input
        process = task
        DispatchQueue.global().async {
            let data = output.fileHandleForReading.availableData
            let line = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.main.async {
                guard self.process === task else { return }
                guard let port = UInt16(line), port > 0, task.isRunning else {
                    self.stop()
                    completion(nil)
                    return
                }
                self.url = URL(string: "http://127.0.0.1:\(port)/")
                completion(self.url)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
            if self.process === task && self.url == nil {
                self.stop()
                completion(nil)
            }
        }
    }

    func stop() {
        input?.fileHandleForWriting.closeFile()
        input = nil
        if let process = process, process.isRunning { process.terminate() }
        process = nil
        url = nil
    }
}
