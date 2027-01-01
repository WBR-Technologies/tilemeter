
// Appended to main.swift by smoke.sh, never compiled into a distribution.
extension AppDelegate {
    func verifyPanel(attempts: Int = 60) {
        let check = """
        (() => {
          const logo = document.querySelector('.logo .on-dark')
          if (!logo?.naturalWidth || !logo.clientWidth) return 'Missing dark theme logo'
          const rows = document.querySelectorAll('tbody tr')
          const cells = document.querySelectorAll('.reading b')
          if (cells.length !== 11) return document.body?.innerText || 'Loading'
          if (rows.length !== 5 || cells[1].textContent !== '37%') return 'Incorrect usage'
          for (const cell of cells) {
            const meter = cell.closest('.meter')
            const track = meter.querySelector('.meter-track')?.getBoundingClientRect()
            const fill = meter.querySelector('.meter-fill')?.getBoundingClientRect()
            if (!track?.width || !fill || track.height !== 6) return 'Missing continuous bar'
            const expected = track.width * parseFloat(cell.textContent) / 100
            if (Math.abs(fill.width - expected) > 0.1) return 'Bar width does not match usage'
          }
          const groups = document.querySelectorAll('tbody')
          if (groups.length !== 4) return 'Incorrect subscription count'
          for (const group of groups) {
            const handles = group.querySelectorAll('.grip')
            if (handles.length !== 1) return 'Expected one handle per subscription'
            const center = ({ top, bottom }) => (top + bottom) / 2
            if (Math.abs(center(handles[0].getBoundingClientRect()) - center(group.getBoundingClientRect())) > 1)
              return 'Handle misaligned'
            if (Array.from(group.rows).slice(1).some(row => getComputedStyle(row).borderTopWidth !== '0px'))
              return 'Unexpected divider inside subscription'
          }
          if (Array.from(document.querySelectorAll('.identity strong, .identity small, .reading'))
            .some(node => node.scrollWidth > node.clientWidth + 1)) return 'Content clipped'
          return 'ready'
        })()
        """
        webView.evaluateJavaScript(check) { value, error in
            if value as? String == "ready" && self.popover.contentSize == NSSize(width: panelWidth, height: 404) {
                self.snapshot(self.path("TILEMETER_SNAPSHOT")) { self.verifySettings() }
            } else if attempts > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                    self.verifyPanel(attempts: attempts - 1)
                }
            } else {
                print("Panel verification failed", value ?? "", error ?? "", self.popover.contentSize)
                exit(1)
            }
        }
    }

    private func path(_ key: String) -> String? { ProcessInfo.processInfo.environment[key] }

    private func snapshot(_ path: String?, then next: @escaping () -> Void) {
        // Offscreen, the web view follows the popover's size only when told to.
        popover.contentViewController?.view.setFrameSize(popover.contentSize)
        let config = WKSnapshotConfiguration()
        config.rect = NSRect(origin: .zero, size: popover.contentSize)
        config.snapshotWidth = NSNumber(value: popover.contentSize.width * 2 / (NSScreen.main?.backingScaleFactor ?? 1))
        webView.takeSnapshot(with: config) { image, error in
            guard let data = image?.tiffRepresentation,
                  let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:]) else {
                print("Could not capture the dashboard", error ?? "")
                exit(1)
            }
            if let path = path {
                try! png.write(to: URL(fileURLWithPath: path))
            }
            next()
        }
    }

    private func verifySettings() {
        webView.evaluateJavaScript("document.getElementById('settings').click()") { _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                let check = """
                // Offscreen WebKit suspends the CSS transition until the panel is shown.
                document.getAnimations().forEach(animation => animation.finish());
                const button = document.getElementById('update');
                const display = (action, message) => window.onTilemeterSettings({
                  enabled: false, version: '\(self.version)', update: {action, message}
                });
                const ready = !button.disabled && button.dataset.action === 'check' &&
                  button.textContent === 'Check for Updates';
                display('', 'Downloading update… 64%');
                const busy = button.disabled && document.getElementById('update-status').textContent === 'Downloading update… 64%';
                display('install', 'Update available');
                const offered = !button.disabled && button.dataset.action === 'install' &&
                  button.textContent === 'Update & Restart';
                display('check', 'You’re up to date');
                ready && busy && offered && !document.getElementById('preferences').inert &&
                document.getElementById('dashboard').inert &&
                !document.getElementById('login').disabled &&
                document.getElementById('version').innerText === 'Version \(self.version)'
                """
                self.webView.evaluateJavaScript(check) { result, error in
                    // The width stays; the layout checks below cover the height.
                    guard result as? Bool == true, self.popover.contentSize.width == panelWidth else {
                        print("Settings failed", result ?? "", error ?? "", self.popover.contentSize)
                        exit(1)
                    }
                    self.snapshot(self.path("TILEMETER_SETTINGS_SNAPSHOT")) { self.verifyAppearance() }
                }
            }
        }
    }

    private func verifyAppearance() {
        let check = """
        (() => {
          const icons = () => Array.from(document.querySelectorAll('.provider img'),
            image => image.src + getComputedStyle(image).filter).join('|')
          const original = icons()
          for (const theme of ['system', 'dark', 'light']) {
            const button = document.querySelector('[data-appearance=' + theme + ']')
            button.click()
            if (button.getAttribute('aria-pressed') !== 'true') return false
            const logos = Array.from(document.querySelectorAll('.logo img')).filter(img => img.clientWidth)
            const expected = 'on-' + document.documentElement.dataset.theme
            if (logos.length !== 1 || !logos[0].classList.contains(expected) || !logos[0].naturalWidth) return false
          }
          document.querySelector('#done').click()
          return document.documentElement.dataset.theme === 'light' && original && icons() === original
        })()
        """
        webView.evaluateJavaScript(check) { result, error in
            guard result as? Bool == true else {
                print("Appearance or provider icons failed", result ?? "", error ?? "")
                exit(1)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                self.webView.evaluateJavaScript("document.getAnimations().forEach(a => a.finish())") { _, _ in
                    self.snapshot(self.path("TILEMETER_LIGHT_SNAPSHOT")) { self.verifyMode() }
                }
            }
        }
    }

    // The app told the server where to keep readings, and only what rows display went there.
    private func verifyReadings() {
        let file = ProcessInfo.processInfo.environment["TILEMETER_READINGS"] ?? ""
        let data = FileManager.default.contents(atPath: file) ?? Data()
        let rows = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        guard rows.count == 4, rows.allSatisfy({ Set($0.keys).isSubset(of: ["id", "plan", "meters", "fetchedAt"]) }) else {
            print("Readings were not kept", rows.count, rows.first?.keys.sorted() ?? [])
            exit(1)
        }
    }

    private func verifyMode() {
        verifyReadings()
        webView.evaluateJavaScript("""
            document.querySelector('#settings').click();
            document.querySelector('#preferences button[data-mode=left]').click();
            document.querySelector('#done').click();
            document.getAnimations().forEach(animation => animation.finish());
            Array.from(document.querySelectorAll('.meter')).every(meter =>
              meter.querySelector('.meter-fill').style.width === meter.querySelector('b').textContent
            ) && document.querySelector('.reading b').textContent === '0%'
            """) { result, _ in
            guard result as? Bool == true else {
                print("Remaining percentages or bars failed")
                exit(1)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                guard UserDefaults.standard.dictionary(forKey: "preferences")?["mode"] as? String == "left" else {
                    print("Preferences did not reach the app")
                    exit(1)
                }
                self.verifyLayouts()
            }
        }
    }
}
// The panel must fit its content at every column count, and keep its width through loading, failures and Settings.
extension AppDelegate {
    private func verifyLayouts() {
        // Stand-in answers so one run can show any mix of tools and limits.
        let setup = """
        const real = window.fetch
        const all = await (await real('/api/providers?all=1', { headers: { 'X-Tilemeter-Session': window.tilemeterSession } })).json()
        const json = body => new Response(JSON.stringify(body))
        window.total = all.length // every registered tool
        const fake = window.fake = { list: [], usage: {}, fail: false, gate: null }
        window.fetch = async (url, options) => {
          if (url === '/api/providers?all=1') return real(url, options)
          if (fake.fail) return new Response('', { status: 500 })
          if (url === '/api/providers') return json(fake.list)
          await fake.gate
          return json(fake.usage[url.split('/')[3].split('?')[0]])
        }
        const fetchedAt = new Date(new Date().setHours(0, 7)).toISOString()
        window.show = (...rows) => {
          fake.list = all.slice(0, rows.length)
          fake.list.forEach(({ id }, i) => fake.usage[id] = { status: 'ok', source: { fetchedAt },
            meters: rows[i].map((window, n) => ({ window, label: window, usedPct: 20 + 25 * n, resetsAt: new Date(Date.now() + 7200000) })) })
          document.querySelector('#refresh').click()
        }
        // Two accounts and a model-scoped limit, with the longest numbers and dates a row can hold.
        window.showAccounts = () => {
          const later = days => new Date(Date.now() + days * 86400000 + 7200000)
          const meter = (window, usedPct, days, group) => ({ window, label: window, usedPct, group, resetsAt: later(days) })
          fake.list = [{ ...all[0] }, { ...all[0], id: all[0].id + '-0a1b2c3d', account: 'Personal Projects' }]
          const reading = meters => ({ status: 'ok', plan: 'Max', source: { fetchedAt }, meters })
          fake.usage[fake.list[0].id] = reading([meter('5h', 12, 0), meter('weekly', 26, 3), meter('weekly', 43, 3, 'Fable')])
          fake.usage[fake.list[1].id] = reading([meter('5h', 100, 0), meter('weekly', 100, 27), meter('weekly', 100, 6, 'Fable')])
          document.querySelector('#refresh').click()
        }
        // The usual sign-in signed out (first tool) or on an API key (second), each beside a second account.
        window.showSignedOutDefaults = () => {
          const second = [{ ...all[1] }, { ...all[1], id: all[1].id + '-0a1b2c3d', account: 'work' }]
          fake.usage[fake.list[0].id] = { status: 'signed-out', meters: [] }
          fake.usage[second[0].id] = { status: 'signed-out', meters: [], error: 'Signed in with an API key, which has no plan limits.' }
          fake.usage[second[1].id] = { status: 'ok', plan: 'ChatGPT Plus', source: { fetchedAt },
            meters: [{ window: '5h', usedPct: 29 }, { window: 'weekly', usedPct: 61 }] }
          fake.list.push(...second)
          document.querySelector('#refresh').click()
        }
        window.firstNames = [all[0].name, all[1].name]
        """
        let steps: [(name: String, script: String, width: CGFloat)] = [
            ("one-column", "show(['weekly'])", 420),
            ("two-columns", "show(['5h', 'weekly'], ['5h', 'weekly'])", 540),
            ("three-columns", "show(['5h', 'weekly'], ['weekly'], ['rolling', 'weekly', 'monthly'])", 708),
            ("four-rows", "show(['5h', 'weekly'], ['weekly'], ['5h'], ['weekly'])", 540),
            ("loading", "fake.gate = new Promise(done => fake.release = done); document.querySelector('#refresh').click()", 540),
            ("loaded", "fake.release(); fake.gate = null", 540),
            // A new revision makes every row new, as on first open: names and placeholders before any reading.
            ("first-load", "fake.gate = new Promise(done => fake.release = done); fake.list = fake.list.map(row => ({ ...row, revision: 1 })); document.querySelector('#refresh').click()", 708),
            ("first-loaded", "fake.release(); fake.gate = null", 540),
            // What an earlier run saw shows at once, marked, and a number from before its reset is not shown.
            ("remembered", "fake.gate = new Promise(done => fake.release = done); const at = ms => new Date(Date.now() + ms).toISOString(); fake.list = fake.list.map(row => ({ ...row, revision: 2, last: { status: 'stale', source: { mode: 'remembered', fetchedAt: at(-60000) }, meters: [{ window: '5h', usedPct: 81, resetsAt: at(-1000) }, { window: 'weekly', usedPct: 64, resetsAt: at(3600000) }] } })); document.querySelector('#refresh').click()", 540),
            ("remembered-replaced", "fake.release(); fake.gate = null", 540),
            ("failed", "fake.fail = true; document.querySelector('#refresh').click()", 540),
            ("failed-settings", "document.querySelector('#settings').click()", 540),
            ("recovered", "document.querySelector('#done').click(); fake.fail = false; show(['weekly'], ['weekly'])", 420),
            ("accounts", "document.querySelector('[data-mode=used]').click(); showAccounts()", 540),
            ("reset-clock", "document.querySelector('[data-resets=clock]').click()", 540),
            ("reset-settings", "document.querySelector('#settings').click()", 540),
            ("reset-left", "document.querySelector('[data-resets=left]').click(); document.querySelector('#done').click()", 540),
            ("signed-out-defaults", "showSignedOutDefaults()", 540),
            ("empty-light", "show()", 420),
            ("empty-dark", "document.querySelector('[data-appearance=dark]').click()", 420),
            ("empty-settings", "document.querySelector('#settings').click()", 420),
        ]
        webView.callAsyncJavaScript(setup, arguments: [:], in: nil, in: .page) { result in
            if case .failure(let error) = result { print("Layout setup failed", error); exit(1) }
            self.verifyLayout(steps[...])
        }
    }

    private func verifyLayout(_ steps: ArraySlice<(name: String, script: String, width: CGFloat)>) {
        guard let step = steps.first else {
            print("Tilemeter native smoke test passed")
            NSApp.terminate(nil)
            return
        }
        webView.evaluateJavaScript(step.script + "; 0") { _, error in
            if let error = error { print("Layout step failed", step.name, error); exit(1) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { self.checkLayout(steps, attempts: 20) }
        }
    }

    private func checkLayout(_ steps: ArraySlice<(name: String, script: String, width: CGFloat)>, attempts: Int) {
        let step = steps[steps.startIndex]
        // Offscreen WebKit only reports a new size when it renders, which a snapshot forces.
        snapshot(nil) {
            let check = """
            (() => {
              // The refresh spinner is endless and cannot be finished.
              document.getAnimations().filter(a => a.effect.getComputedTiming().endTime < Infinity).forEach(a => a.finish())
              document.documentElement.classList.remove('material') // solid background in screenshots
              const box = node => node.getBoundingClientRect()
              const app = box(document.querySelector('.app'))
              const view = document.querySelector('#dashboard:not([inert]), #preferences:not([inert])')
              let problem = ''
              if (Math.abs(box(view).bottom + 10 - app.bottom) > 1) problem = 'blank space'
              if (view.scrollWidth > view.clientWidth) problem = 'content too wide'
              if (Array.from(view.querySelectorAll('button')).some(node => box(node).right > app.right - 17 + .5)) problem = 'clipped control'
              if (Array.from(view.querySelectorAll('.meter-track')).some(node => Math.abs(box(node).width - 144) > .5)) problem = 'bar width changed'
              const names = Array.from(view.querySelectorAll('#empty:not([hidden]) li'), item => item.children[1].textContent)
              const icons = Array.from(view.querySelectorAll('#empty:not([hidden]) img'))
              for (const reading of view.querySelectorAll('.reading')) {
                const [value, note] = [reading.querySelector('b'), reading.querySelector('.reset')].map(box)
                if (reading.scrollWidth > reading.clientWidth || note.left < value.right - .5 || note.right > box(reading).right + .5) problem = 'reset time clipped'
              }
              const times = Array.from(view.querySelectorAll('.reset'), node => node.textContent)
              if ('\(step.name)' === 'reset-clock' && !(times.length === 6 && times.every(text => /\\d:\\d\\d/.test(text)) && view.querySelector('.clock'))) problem = 'clock times ' + times
              if ('\(step.name)' === 'reset-left' && view.querySelector('.clock')) problem = 'still clock times ' + times
              const titles = Array.from(view.querySelectorAll('.identity strong'), node => node.textContent).join()
              const subtitles = Array.from(view.querySelectorAll('.identity small'), node => node.textContent).join()
              if ('\(step.name)' === 'accounts' && (titles !== [window.firstNames[0], window.firstNames[0], 'Personal Projects', 'Personal Projects'].join() || subtitles !== 'Max,Fable,Max,Fable'
                || Array.from(view.querySelectorAll('.identity strong')).some(node => node.scrollWidth > node.clientWidth))) problem = 'account labels ' + titles + ' | ' + subtitles
              if ('\(step.name)' === 'signed-out-defaults' && (titles !== [window.firstNames[0], 'Personal Projects', 'Personal Projects', window.firstNames[1], 'work'].join()
                || subtitles !== ',Max,Fable,,ChatGPT Plus'
                || Array.from(view.querySelectorAll('.identity strong, .identity small')).some(node => node.scrollWidth > node.clientWidth + 1)
                || !view.textContent.includes(window.firstNames[1] + ' — Signed in with an API key'))) problem = 'signed-out default rows ' + titles + ' | ' + subtitles
              const ghosts = view.querySelectorAll('.ghost .meter-track').length
              if ('\(step.name)' === 'first-load' && !(ghosts && !view.querySelector('.reading') && titles.split(',').length === 4
                && subtitles === Array(4).fill('Checking usage…').join())) problem = 'no loading rows ' + ghosts + ' | ' + subtitles
              if ('\(step.name)' === 'first-loaded' && (ghosts || !view.querySelector('.reading'))) problem = 'placeholders left ' + ghosts
              const marked = view.querySelectorAll('tbody.remembered.updating').length
              const values = Array.from(view.querySelectorAll('tbody:first-of-type .reading b'), node => node.textContent).join()
              if ('\(step.name)' === 'remembered' && !(marked === 4 && values === '—,36%' && document.querySelector('#updated').textContent === 'Updating…'))
                problem = 'remembered rows ' + marked + ' | ' + values
              if ('\(step.name)' === 'remembered-replaced' && view.querySelector('tbody.remembered')) problem = 'still marked old'
              if ('\(step.name)'.startsWith('reset-') && window.tilemeterHour12 === undefined) problem = 'hour cycle not passed'
              if ('\(step.name)' === 'empty-light' && (names.length !== window.total || icons.some(icon => !icon.naturalWidth))) problem = 'empty list ' + names
              return [Math.ceil(app.width), Math.ceil(app.height), problem]
            })()
            """
            self.webView.evaluateJavaScript(check) { value, error in
                let size = self.popover.contentSize
                guard let found = value as? [Any], found[2] as? String == "",
                      size.width == step.width, found[0] as? CGFloat == step.width,
                      found[1] as? CGFloat == size.height else {
                    if attempts > 0 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                            self.checkLayout(steps, attempts: attempts - 1)
                        }
                        return
                    }
                    print("Layout failed", step.name, value ?? "", error ?? "", size)
                    exit(1)
                }
                print("  \(step.name): \(Int(size.width))×\(Int(size.height))")
                let saved = UserDefaults.standard.dictionary(forKey: "preferences")?["resets"] as? String
                if ["reset-clock": "clock", "reset-left": "left"][step.name].map({ $0 != saved }) == true {
                    print("Reset time choice was not saved", saved ?? "nothing")
                    exit(1)
                }
                self.verifyLayout(steps.dropFirst())
            }
        }
    }
}
UserDefaults.standard.set(true, forKey: "welcomed")
UserDefaults.standard.removeObject(forKey: "preferences")
DispatchQueue.main.asyncAfter(deadline: .now() + 1) { delegate.verifyPanel() }
DispatchQueue.main.asyncAfter(deadline: .now() + 45) { print("Smoke test timed out"); exit(1) }
application.run()
