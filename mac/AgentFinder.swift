// Agent Finder: a native window around the local web UI.
// Starts the bundled server (unless one is already running), shows one window,
// and stops the server it started when the app quits.
import Cocoa
import WebKit
import AVFoundation

// Read-aloud through macOS's own speech engine. WebKit's speechSynthesis only offers the
// standard voices; this one also gets the downloaded Enhanced/Premium ones.
final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
    let synth = AVSpeechSynthesizer()
    var current: AVSpeechUtterance?
    var reply: ((Any?, String?) -> Void)?
    override init() { super.init(); synth.delegate = self }

    func voice(_ lang: String) -> AVSpeechSynthesisVoice? {
        let code = lang.hasPrefix("zh") ? "zh-CN" : "en-US"
        let good = ["Tingting", "Lili", "Lilian", "Yu-shu", "Han", "Samantha", "Ava", "Zoe", "Allison", "Susan", "Evan", "Nathan", "Tom"]
        func rank(_ v: AVSpeechSynthesisVoice) -> Int {
            let q = v.quality == .premium ? 30 : v.quality == .enhanced ? 20 : 10
            return q + (good.contains { v.name.hasPrefix($0) } ? 5 : 0)
        }
        let vs = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language == code && !$0.voiceTraits.contains(.isNoveltyVoice) && !$0.voiceTraits.contains(.isPersonalVoice)
        }
        return vs.max { rank($0) < rank($1) } ?? AVSpeechSynthesisVoice(language: code)
    }
    // Replies with the voice's name when the sentence is done, or false if it was stopped.
    func speak(_ text: String, lang: String, rate: Double, reply r: @escaping (Any?, String?) -> Void) {
        finish(false)
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        let u = AVSpeechUtterance(string: text)
        u.voice = voice(lang)
        u.rate = min(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * Float(rate))
        current = u; reply = r
        synth.speak(u)
    }
    func stop() { finish(false); synth.stopSpeaking(at: .immediate) }
    func finish(_ result: Any) { let r = reply; reply = nil; current = nil; r?(result, nil) }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) {
        if u === current { finish(u.voice?.name ?? true) }
    }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) {
        if u === current { finish(false) }
    }
}

// Set per build by build-app.sh: the release app uses 4777, the dev app 4778.
let info = Bundle.main.infoDictionary ?? [:]
let port = Int(info["AFPort"] as? String ?? "") ?? 4777
let channel = info["AFChannel"] as? String ?? "release"
let appName = info["CFBundleName"] as? String ?? "Agent Finder"
let stateDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".agent-finder")
let logName = channel == "dev" ? "server-dev.log" : "server.log"

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    var window: NSWindow!
    var web: WKWebView!
    var server: Process?
    var pollTimer: Timer?
    var waited = 0.0
    let speaker = Speaker()

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        // The terminal's selection isn't a page selection, so WebKit's own Copy can't see it.
        // The page copies and pastes through this instead.
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "clip")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "tts")
        web = WKWebView(frame: .zero, configuration: config)
        web.uiDelegate = self
        let savedZoom = UserDefaults.standard.double(forKey: "pageZoom")
        if savedZoom > 0 { web.pageZoom = CGFloat(savedZoom) }
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = appName
        if channel == "dev" { NSApp.dockTile.badgeLabel = "DEV" }
        window.contentView = web
        window.minSize = NSSize(width: 700, height: 420)
        window.center()
        window.setFrameAutosaveName(channel == "dev" ? "AgentFinderDevMain" : "AgentFinderMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        web.loadHTMLString("<body style='font:15px -apple-system;color:#888;display:flex;align-items:center;justify-content:center;height:90vh'>\(appName) 启动中…</body>", baseURL: nil)
        if !serverUp() { startServer() }
        pollTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] t in
            guard let self = self else { return }
            self.waited += 0.25
            if self.serverUp(), let token = self.token() {
                t.invalidate()
                self.web.load(URLRequest(url: URL(string: "http://127.0.0.1:\(port)/#t=\(token)")!))
            } else if self.waited > 25 {
                t.invalidate()
                let log = stateDir.appendingPathComponent(logName).path
                self.web.loadHTMLString("<body style='font:14px -apple-system;padding:30px'>没能启动后台服务。请看 \(log)</body>", baseURL: nil)
            }
        }
    }

    // Closing the window quits, so the Dock dot always means "it's running".
    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationWillTerminate(_ note: Notification) {
        if let s = server, s.isRunning { s.terminate() }
    }

    func serverUp() -> Bool {
        var ok = false
        let sem = DispatchSemaphore(value: 0)
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/")!)
        req.timeoutInterval = 0.5
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            ok = (resp as? HTTPURLResponse)?.statusCode == 200
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 1)
        return ok
    }

    func token() -> String? {
        let t = try? String(contentsOf: stateDir.appendingPathComponent("token"), encoding: .utf8)
        let s = t?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (s?.count == 32) ? s : nil
    }

    func startServer() {
        let appDir = Bundle.main.resourceURL!.appendingPathComponent("app").path
        try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
        let logURL = stateDir.appendingPathComponent(logName)
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        let p = Process()
        // A login shell finds node and claude the same way your Terminal does.
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "exec node \"$AF_APP/server.js\""]
        var env = ProcessInfo.processInfo.environment
        env["AF_APP"] = appDir
        env["NO_OPEN"] = "1"
        env["PORT"] = String(port)
        env["AF_CHANNEL"] = channel
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin")
        p.environment = env
        p.currentDirectoryURL = URL(fileURLWithPath: appDir)
        if let h = try? FileHandle(forWritingTo: logURL) { p.standardOutput = h; p.standardError = h }
        do { try p.run(); server = p } catch { NSLog("Agent Finder: could not start server: \(error)") }
    }

    // confirm() and alert() from the page.
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = message
        a.addButton(withTitle: "好"); a.addButton(withTitle: "取消")
        completionHandler(a.runModal() == .alertFirstButtonReturn)
    }
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = message; a.runModal(); completionHandler()
    }
    // Links that try to open a new window go to the default browser instead.
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url { NSWorkspace.shared.open(u) }
        return nil
    }

    // A clicked link to anywhere other than our own server opens in the default browser,
    // instead of navigating the app's only window away.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let u = action.request.url, action.navigationType == .linkActivated || action.targetFrame == nil,
           let host = u.host, host != "127.0.0.1", host != "localhost" {
            NSWorkspace.shared.open(u)
            decisionHandler(.cancel); return
        }
        decisionHandler(.allow)
    }

    @objc func reload(_ sender: Any?) { web.reload() }

    // Page zoom (⌘+ / ⌘- / ⌘0), remembered between launches.
    func setZoom(_ z: CGFloat) {
        let v = min(2.0, max(0.6, (z * 10).rounded() / 10))
        web.pageZoom = v
        UserDefaults.standard.set(Double(v), forKey: "pageZoom")
    }
    @objc func zoomIn(_ sender: Any?) { setZoom(web.pageZoom + 0.1) }
    @objc func zoomOut(_ sender: Any?) { setZoom(web.pageZoom - 0.1) }
    @objc func zoomReset(_ sender: Any?) { setZoom(1.0) }

    // window.webkit.messageHandlers.clip.postMessage({op: "copy", text}) / ({op: "read"}) -> clipboard text.
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let body = m.body as? [String: Any] ?? [:]
        if m.name == "tts" {
            // {op: "speak", text, lang: "zh"|"en", rate} -> voice name when done / false if stopped; {op: "stop"}.
            switch body["op"] as? String {
            case "speak":
                speaker.speak(body["text"] as? String ?? "", lang: body["lang"] as? String ?? "en",
                              rate: body["rate"] as? Double ?? 1.0, reply: replyHandler)
            case "stop":
                speaker.stop(); replyHandler(true, nil)
            default:
                replyHandler(nil, "unknown op")
            }
            return
        }
        let pb = NSPasteboard.general
        switch body["op"] as? String {
        case "copy":
            pb.clearContents()
            pb.setString(body["text"] as? String ?? "", forType: .string)
            replyHandler(true, nil)
        case "read":
            replyHandler(pb.string(forType: .string) ?? "", nil)
        default:
            replyHandler(nil, "unknown op")
        }
    }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "隐藏 \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 \(appName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        // Without an Edit menu, Cmd+C / Cmd+V don't reach the web view.
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let viewItem = NSMenuItem(); main.addItem(viewItem)
        let view = NSMenu(title: "显示")
        let r = NSMenuItem(title: "重新载入", action: #selector(reload(_:)), keyEquivalent: "r"); r.target = self
        view.addItem(r)
        view.addItem(.separator())
        for (title, sel, key) in [("放大", #selector(zoomIn(_:)), "="), ("缩小", #selector(zoomOut(_:)), "-"), ("实际大小", #selector(zoomReset(_:)), "0")] {
            let z = NSMenuItem(title: title, action: sel, keyEquivalent: key); z.target = self; view.addItem(z)
        }
        // ⌘+ is really ⌘= on a US keyboard; also accept ⌘⇧= (the "+" key with shift).
        let plus = NSMenuItem(title: "放大", action: #selector(zoomIn(_:)), keyEquivalent: "+"); plus.target = self
        plus.isHidden = true; plus.allowsKeyEquivalentWhenHidden = true; view.addItem(plus)
        viewItem.submenu = view

        let winItem = NSMenuItem(); main.addItem(winItem)
        let win = NSMenu(title: "窗口")
        win.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "W") // ⇧⌘W; ⌘W closes a conversation tab inside the page
        winItem.submenu = win
        NSApp.windowsMenu = win
        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
