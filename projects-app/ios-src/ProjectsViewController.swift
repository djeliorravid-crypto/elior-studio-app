// Elior Projects — view controller. Adds a native file-drop path for the Mac
// (iPhone/iPad app on Apple Silicon): files dragged from Finder are read
// natively and handed to the page as a normal DOM `drop` event whose
// dataTransfer.files holds real File objects — exactly what the studio page's
// own drop handler (and its file picker flow) expects. Large WAVs are passed
// in chunks so memory stays sane.
import UIKit
import WebKit
import Capacitor
import UniformTypeIdentifiers
import UserNotifications

// No @objc(...) rename: the storyboard looks the class up by its Swift name (_TtC3App22ProjectsViewController).
class ProjectsViewController: CAPBridgeViewController, UIDropInteractionDelegate {
    private var dropInteraction: UIDropInteraction?
    private var topPin: NSLayoutConstraint?

    #if targetEnvironment(macCatalyst)
    // Height of the window's title bar that covers the content: the gap between the NSWindow's frame top
    // and its contentLayoutRect top (AppKit, read through the runtime). Falls back to the safe area.
    private func titlebarGap() -> CGFloat {
        typealias RectFn = @convention(c) (AnyObject, Selector) -> CGRect
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let wins = app.value(forKey: "windows") as? [NSObject] else { return 0 }
        var best: CGFloat = 0
        for w in wins {
            let fs = NSSelectorFromString("frame"), cs = NSSelectorFromString("contentLayoutRect")
            guard w.responds(to: cs) else { continue }
            let f = unsafeBitCast(w.method(for: fs), to: RectFn.self)(w, fs)
            let c = unsafeBitCast(w.method(for: cs), to: RectFn.self)(w, cs)
            let gap = f.height - (c.origin.y + c.height)
            if gap > best && gap < 120 { best = gap }
        }
        return best
    }
    private func updateTopPin() {
        guard let pin = topPin else { return }
        let want = max(view.safeAreaInsets.top, titlebarGap())
        if abs(pin.constant - want) > 0.5 { pin.constant = want }
        diag["titlebar"] = Int(want)
    }
    override open func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); updateTopPin() }
    override open func viewSafeAreaInsetsDidChange() { super.viewSafeAreaInsetsDidChange(); updateTopPin() }
    #endif

    // diagnostics the page can read (window.studioNativeDiag) — no personal data
    var diag: [String: Any] = [:] { didSet { publishDiag() } }
    private func publishDiag() {
        guard let d = try? JSONSerialization.data(withJSONObject: diag), let j = String(data: d, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.studioNativeDiag=\(j);true", completionHandler: nil)
    }
    private var timer: Timer?

    // Build marker in the user agent ("EliorProjects/<build>") so the server can see which build is running.
    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let c = super.webViewConfiguration(for: instanceConfiguration)
        let b = (Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "0"
        c.applicationNameForUserAgent = ((c.applicationNameForUserAgent ?? "") + " EliorProjects/" + b).trimmingCharacters(in: .whitespaces)
        return c
    }

    private var diagChecks = 0
    private func logBridgeCheck() {
        // EP-DIAG lines: host + whether the bridge is visible to the page (no personal data)
        webView?.evaluateJavaScript("location.host+'|push='+!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.push)+'|flag='+(typeof window.studioNativePush)+'|cap='+!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.bridge)") { r, e in
            epDiag("check " + ((r as? String) ?? (e?.localizedDescription ?? "nil")))
        }
    }

    override open func capacitorDidLoad() {
        epDiag("capacitorDidLoad class=\(type(of: self)) webView=\(webView == nil ? "nil" : "ok")")
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] t in
            guard let s = self else { t.invalidate(); return }
            s.diagChecks += 1; s.logBridgeCheck(); if s.diagChecks >= 12 { t.invalidate() }
        }
        // Push bridge. NOTE: Capacitor replaces the configuration's userContentController after
        // webViewConfiguration(for:), so it must be added here, on the web view's live controller.
        // capacitorDidLoad runs before the first page load, so the page sees it from the start, on every host.
        // Capacitor's NotificationRouter takes the notification delegate by default and shows nothing while the app
        // is open; give it back to our AppDelegate (banner + sound + list in the foreground).
        if let d = UIApplication.shared.delegate as? UNUserNotificationCenterDelegate { UNUserNotificationCenter.current().delegate = d }
        if #available(iOS 16.4, *) { webView?.isInspectable = true }   // Safari ▸ Develop can inspect the app's page
        if let ucc = webView?.configuration.userContentController {
            ucc.removeScriptMessageHandler(forName: "push", contentWorld: .page)
            ucc.addScriptMessageHandler(PushMessageProxy(owner: self), contentWorld: .page, name: "push")
            ucc.addUserScript(WKUserScript(source: "window.studioNativePush={available:true,platform:'\(ProjectsViewController.plat)'};", injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page))
            epDiag("push bridge registered")
        } else { epDiag("no userContentController") }
        #if targetEnvironment(macCatalyst)
        // On the Mac the window's title bar sits over the top of the content. Host the web view in a
        // container and pin its top to the safe area, so the page starts below the title bar.
        if let wv = webView, view === wv {
            let box = UIView(frame: wv.frame)
            box.backgroundColor = UIColor(red: 0x14 / 255.0, green: 0x1a / 255.0, blue: 0x3c / 255.0, alpha: 1)
            view = box
            box.addSubview(wv)
            wv.translatesAutoresizingMaskIntoConstraints = false
            let top = wv.topAnchor.constraint(equalTo: box.topAnchor)
            topPin = top
            NSLayoutConstraint.activate([
                top,
                wv.bottomAnchor.constraint(equalTo: box.bottomAnchor),
                wv.leadingAnchor.constraint(equalTo: box.leadingAnchor),
                wv.trailingAnchor.constraint(equalTo: box.trailingAnchor)
            ])
        }
        #endif
        // WebKit recreates its content view lazily; keep our interaction in charge.
        timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            self?.installDrop()
            #if targetEnvironment(macCatalyst)
            self?.updateTopPin()
            self?.diag["menuBar"] = MenuBarExtra.shared.status
            if let st = self?.webView?.configuration.websiteDataStore.httpCookieStore { MenuBarExtra.shared.refreshCookies(from: st) }
            #endif
            self?.diag["pushBridge"] = true
            self?.syncTokenToPage()
            if !ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--ep-origin=") }), let u = self?.webView?.url, let h = u.host, !h.hasSuffix("github.io"), let sc = u.scheme { UserDefaults.standard.set(sc + "://" + h, forKey: "ep_origin") }
        }
        installDrop()
        #if targetEnvironment(macCatalyst)
        MenuBarExtra.shared.install(vc: self)
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            if let s = self { MenuBarExtra.shared.install(vc: s) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in if let s = self { MenuBarExtra.shared.install(vc: s) } }
        #endif
        NotificationCenter.default.addObserver(forName: .epPushToken, object: nil, queue: .main) { [weak self] _ in self?.registerPush() }
        NotificationCenter.default.addObserver(forName: .epPushError, object: nil, queue: .main) { [weak self] _ in self?.pushFailed() }
        NotificationCenter.default.addObserver(forName: .epOpenURL, object: nil, queue: .main) { [weak self] _ in self?.openPendingURL() }
        pushTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in self?.openPendingURL() }
    }

    // MARK: push — the page's contract: it posts {action:'register'} to messageHandlers.push;
    // we ask permission, register with APNs, and hand the token back via window.studioNativePushToken(token, env).
    private var pushTimer: Timer?
    private var pushWanted = false
    private var pushReplies: [([String: Any]) -> Void] = []
    private var pushDeadline: Timer?
    // Accepts {action:'register'} and also any string / {type|cmd|action: …register|enable|subscribe…}.
    // ALWAYS answers: through the postMessage promise, window.studioNativePushToken / studioNativePushError,
    // and a DOM event "studio-native-push" — so the page never waits on silence.
    fileprivate func handlePushMessage(_ body: Any, reply: @escaping ([String: Any]) -> Void) {
        var word = ""
        if let s = body as? String { word = s }
        else if let d = body as? [String: Any] { word = ((d["action"] ?? d["type"] ?? d["cmd"] ?? d["command"]) as? String) ?? "register" }
        else { word = "register" }
        let w = word.lowercased()
        if w.contains("status") || w.contains("check") {
            UNUserNotificationCenter.current().getNotificationSettings { st in
                DispatchQueue.main.async { reply(["ok": true, "available": true, "permission": ProjectsViewController.permName(st.authorizationStatus), "token": UserDefaults.standard.string(forKey: "ep_push_token") ?? NSNull()]) }
            }
            return
        }
        if w.contains("settings") { DispatchQueue.main.async { if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) } }; reply(["ok": true]); return }
        pushWanted = true
        pushReplies.append(reply)
        UNUserNotificationCenter.current().getNotificationSettings { st in
            if st.authorizationStatus == .denied { DispatchQueue.main.async { self.finishPush(error: "denied") }; return }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, err in
                DispatchQueue.main.async {
                    guard granted else { self.finishPush(error: err.map { "denied: " + $0.localizedDescription } ?? "denied"); return }
                    UserDefaults.standard.removeObject(forKey: "ep_push_error")
                    UIApplication.shared.registerForRemoteNotifications()
                    self.pushDeadline?.invalidate()
                    self.pushDeadline = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
                        self?.finishPush(error: UserDefaults.standard.string(forKey: "ep_push_error") ?? "no token from Apple (timeout)")
                    }
                    if UserDefaults.standard.string(forKey: "ep_push_token") != nil { self.registerPush() }   // token from an earlier launch
                }
            }
        }
    }
    private static func permName(_ s: UNAuthorizationStatus) -> String {
        switch s { case .authorized: return "granted"; case .denied: return "denied"; case .provisional: return "provisional"; case .ephemeral: return "ephemeral"; default: return "default" }
    }
    private var pushEnv: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
    private func registerPush() {
        guard pushWanted, let token = UserDefaults.standard.string(forKey: "ep_push_token") else { return }
        pushDeadline?.invalidate()
        let r: [String: Any] = ["ok": true, "token": token, "environment": pushEnv, "platform": ProjectsViewController.plat]
        pushReplies.forEach { $0(r) }; pushReplies.removeAll()
        webView?.evaluateJavaScript("window.studioNativePushToken && window.studioNativePushToken('\(token)','\(pushEnv)','\(Bundle.main.bundleIdentifier ?? "")'); window.dispatchEvent(new CustomEvent('studio-native-push',{detail:{ok:true,token:'\(token)',environment:'\(pushEnv)'}})); true", completionHandler: nil)
    }
    // Keep the platform's copy of this device's token current: whenever notifications are allowed and the
    // platform page is loaded, hand it the live token once per page load (not only when the button is pressed).
    private var pushAllowed = false
    private var lastAuthCheck = Date.distantPast
    private func syncTokenToPage() {
        if Date().timeIntervalSince(lastAuthCheck) > 30 {
            lastAuthCheck = Date()
            UNUserNotificationCenter.current().getNotificationSettings { st in
                let ok = st.authorizationStatus == .authorized || st.authorizationStatus == .provisional
                DispatchQueue.main.async {
                    if ok && !self.pushAllowed { UIApplication.shared.registerForRemoteNotifications() }   // refreshes the token
                    self.pushAllowed = ok
                }
            }
        }
        guard pushAllowed, let wv = webView, let host = wv.url?.host, !host.hasSuffix("github.io"), !wv.isLoading,
              let token = UserDefaults.standard.string(forKey: "ep_push_token") else { return }
        let plat = ProjectsViewController.plat, topic = Bundle.main.bundleIdentifier ?? ""
        wv.evaluateJavaScript("(function(){if(window.__epTok==='\(token)'||!window.studioNativePushToken)return 'skip';window.__epTok='\(token)';window.studioNativePushToken('\(token)','\(pushEnv)','\(topic)');return 'sent';})()") { r, _ in
            if (r as? String) == "sent" { epDiag("token synced to page (\(plat), …\(token.suffix(4)))") }
        }
    }
    fileprivate func pushFailed() { if !pushReplies.isEmpty { finishPush(error: UserDefaults.standard.string(forKey: "ep_push_error") ?? "failed") } }
    private func finishPush(error: String) {
        pushDeadline?.invalidate()
        guard !pushReplies.isEmpty || pushWanted else { return }
        let r: [String: Any] = ["ok": false, "reason": error]
        pushReplies.forEach { $0(r) }; pushReplies.removeAll()
        let e = error.replacingOccurrences(of: "\\", with: "").replacingOccurrences(of: "'", with: "")
        webView?.evaluateJavaScript("window.studioNativePushError && window.studioNativePushError('\(e)'); window.dispatchEvent(new CustomEvent('studio-native-push',{detail:{ok:false,reason:'\(e)'}})); true", completionHandler: nil)
    }
    static var plat: String {
        #if targetEnvironment(macCatalyst)
        return "mac"
        #else
        return "ios"
        #endif
    }

    // MARK: notification tap → open the song
    private func openPendingURL() {
        // only the window that is actually on screen (a closed window's controller can linger a while)
        guard let st = view.window?.windowScene?.activationState, st == .foregroundActive || st == .foregroundInactive else { return }
        guard let wv = webView, let u = UserDefaults.standard.string(forKey: "ep_pending_url") else { return }
        if let host = wv.url?.host, host.hasSuffix("github.io"), u.hasPrefix("/"),
           let o = UserDefaults.standard.string(forKey: "ep_origin"), !o.isEmpty, let target = URL(string: o + u) {
            // still on the launcher: skip the home screen and open the target directly
            UserDefaults.standard.removeObject(forKey: "ep_pending_url")
            wv.load(URLRequest(url: target)); epDiag("pending open direct"); return
        }
        guard let host = wv.url?.host, !host.hasSuffix("github.io"), !wv.isLoading else { return }   // wait until the platform page is up
        UserDefaults.standard.removeObject(forKey: "ep_pending_url")
        // only same-site paths or the platform's own hosts
        let ok = u.hasPrefix("/") || u.contains("eliorprojects.com") || u.contains("eliorravid.com") || u.contains("up.railway.app")
        guard ok else { return }
        guard let d = try? JSONSerialization.data(withJSONObject: [u]), let arr = String(data: d, encoding: .utf8) else { return }
        // prefer the page's own functions (no reload); otherwise navigate to the URL
        wv.evaluateJavaScript("""
        (function(u){var p=new URL(u,location.origin),s=p.searchParams;
        if(s.get('new')&&window.studioNew){window.studioNew(s.get('new'));return 'fn';}
        if(s.get('view')==='updates'&&window.studioOpenUpdates){window.studioOpenUpdates();return 'fn';}
        if(s.get('q')&&window.studioSearch){window.studioSearch(s.get('q'));return 'fn';}
        location.href=p.href;return 'nav';})(\(arr)[0])
        """) { r, _ in epDiag("pending open " + ((r as? String) ?? "?")) }
    }

    private func installDrop() {
        guard let wv = webView else { return }
        func strip(_ v: UIView) {
            for i in v.interactions where i is UIDropInteraction && i !== dropInteraction { v.removeInteraction(i) }
            v.subviews.forEach { strip($0) }
        }
        strip(wv)
        if dropInteraction == nil || dropInteraction?.view !== wv {
            let di = UIDropInteraction(delegate: self)
            wv.addInteraction(di)
            dropInteraction = di
        }
    }

    // MARK: UIDropInteractionDelegate
    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        return session.hasItemsConforming(toTypeIdentifiers: [UTType.item.identifier])
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
        return UIDropProposal(operation: .copy)
    }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
        guard let wv = webView else { return }
        let pt = session.location(in: wv)
        let providers = session.items.map { $0.itemProvider }
        let group = DispatchGroup()
        var files: [(name: String, mime: String, data: Data)] = []
        let lock = NSLock()
        for p in providers {
            let typeId = p.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .data) == true }) ?? UTType.data.identifier
            group.enter()
            p.loadFileRepresentation(forTypeIdentifier: typeId) { url, _ in
                defer { group.leave() }
                guard let url = url, let data = try? Data(contentsOf: url) else { return }
                let name = p.suggestedName.map { n in url.pathExtension.isEmpty || n.hasSuffix("." + url.pathExtension) ? n : n + "." + url.pathExtension } ?? url.lastPathComponent
                let ext = (name as NSString).pathExtension
                let mime = UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
                lock.lock(); files.append((name, mime, data)); lock.unlock()
            }
        }
        group.notify(queue: .main) { [weak self] in
            guard let self = self, !files.isEmpty else { return }
            self.sendFiles(files, at: pt, in: wv)
        }
    }

    // MARK: hand the files to the page
    private func js(_ wv: WKWebView, _ code: String, _ done: @escaping () -> Void) {
        wv.evaluateJavaScript(code) { _, _ in done() }
    }

    private func sendFiles(_ files: [(name: String, mime: String, data: Data)], at pt: CGPoint, in wv: WKWebView) {
        let setup = "window.__nd={parts:[],files:[],add:function(b){var s=atob(b),u=new Uint8Array(s.length);for(var i=0;i<s.length;i++)u[i]=s.charCodeAt(i);this.parts.push(u);},close:function(n,t){this.files.push(new File(this.parts,n,{type:t}));this.parts=[];},drop:function(x,y){var dt=new DataTransfer();this.files.forEach(function(f){dt.items.add(f);});var el=document.elementFromPoint(x,y)||document.body;var o={bubbles:true,cancelable:true,clientX:x,clientY:y,dataTransfer:dt};try{el.dispatchEvent(new DragEvent('dragenter',o));el.dispatchEvent(new DragEvent('dragover',o));el.dispatchEvent(new DragEvent('drop',o));}catch(e){}this.files=[];}};true"
        js(wv, setup) { [weak self] in self?.sendFile(0, files, pt, wv) }
    }

    private func sendFile(_ i: Int, _ files: [(name: String, mime: String, data: Data)], _ pt: CGPoint, _ wv: WKWebView) {
        if i >= files.count {
            js(wv, "window.__nd&&window.__nd.drop(\(Double(pt.x)),\(Double(pt.y)));true") {}
            return
        }
        let f = files[i]
        let chunk = 1_500_000
        func step(_ off: Int) {
            if off >= f.data.count {
                let n = f.name.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
                js(wv, "window.__nd.close('\(n)','\(f.mime)');true") { [weak self] in self?.sendFile(i + 1, files, pt, wv) }
                return
            }
            let end = min(off + chunk, f.data.count)
            let b64 = f.data.subdata(in: off..<end).base64EncodedString()
            js(wv, "window.__nd.add('\(b64)');true") { step(end) }
        }
        step(0)
    }
}


#if targetEnvironment(macCatalyst)
// ── Mac menu-bar icon (Mac Catalyst build only) ─────────────────────────
// "EP" by the clock (template image: follows light/dark), with a small red dot when there are new updates.
// Clicking it opens a menu whose first row is a search field that already has the focus:
//   [ search song or album ] · שיר חדש… · גרסה חדשה… · אלבום חדש… · אמן חדש… · ── · הערות ועדכונים (N)
// Catalyst can't import AppKit, so NSStatusBar / NSMenu / NSSearchField are driven through the
// Objective-C runtime. Page hooks (each with a URL fallback):
//   window.studioSearch(q)        else /studio?q=<q>
//   window.studioNew(kind)        else /studio?new=<kind>   (song | version | album | artist)
//   window.studioOpenUpdates()    else /studio?view=updates
//   unread count: window.studioUnreadCount() (number), polled every 30 s and when the menu opens
final class MenuBarExtra: NSObject {
    static let shared = MenuBarExtra()
    weak var vc: ProjectsViewController?
    private var statusItem: NSObject?
    private var button: NSObject?
    private var menu: NSObject?
    private var field: NSObject?
    private var notesItem: NSObject?
    private var unread = 0
    private var lastIconKey = ""
    private var poll: Timer?
    var status = "not-started"

    private typealias FrameInit = @convention(c) (AnyObject, Selector, CGRect) -> Unmanaged<AnyObject>
    private typealias SetSel = @convention(c) (AnyObject, Selector, Selector) -> Void
    private typealias SetSize = @convention(c) (AnyObject, Selector, CGSize) -> Void
    private typealias SetInt = @convention(c) (AnyObject, Selector, Int) -> Void

    private func make(_ cls: String, frame: CGRect) -> NSObject? {
        guard let c = NSClassFromString(cls) as? NSObject.Type,
              let a = c.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject else { return nil }
        let sel = NSSelectorFromString("initWithFrame:")
        let f = unsafeBitCast(a.method(for: sel), to: FrameInit.self)
        return f(a, sel, frame).takeRetainedValue() as? NSObject
    }
    private func setAction(_ o: NSObject, _ action: String) {
        let s = NSSelectorFromString("setAction:")
        unsafeBitCast(o.method(for: s), to: SetSel.self)(o, s, NSSelectorFromString(action))
        o.setValue(self, forKey: "target")
    }

    func install(vc: ProjectsViewController) {
        self.vc = vc
        guard statusItem == nil else { return }
        guard let barCls = NSClassFromString("NSStatusBar") as? NSObject.Type,
              let bar = barCls.perform(NSSelectorFromString("systemStatusBar"))?.takeUnretainedValue() as? NSObject else { status = "no-statusbar"; return }
        let lenSel = NSSelectorFromString("statusItemWithLength:")
        typealias StatusItemFn = @convention(c) (AnyObject, Selector, CGFloat) -> Unmanaged<AnyObject>
        let makeItem = unsafeBitCast(bar.method(for: lenSel), to: StatusItemFn.self)
        guard let item = makeItem(bar, lenSel, -1).takeUnretainedValue() as? NSObject else { status = "no-item"; return }
        statusItem = item
        status = "item"
        // a status item the user once dragged out stays hidden unless we say otherwise
        if item.responds(to: NSSelectorFromString("setAutosaveName:")) { item.setValue("EliorProjectsMenu", forKey: "autosaveName") }
        if item.responds(to: NSSelectorFromString("setVisible:")) { item.setValue(true, forKey: "visible") }
        button = item.value(forKey: "button") as? NSObject
        updateIcon()

        guard let menuCls = NSClassFromString("NSMenu") as? NSObject.Type,
              let itemCls = NSClassFromString("NSMenuItem") as? NSObject.Type else { return }
        let m = menuCls.init()
        m.setValue(false, forKey: "autoenablesItems")
        if m.responds(to: NSSelectorFromString("setMinimumWidth:")) { m.setValue(300, forKey: "minimumWidth") }
        if m.responds(to: NSSelectorFromString("setUserInterfaceLayoutDirection:")) {
            let s = NSSelectorFromString("setUserInterfaceLayoutDirection:")
            unsafeBitCast(m.method(for: s), to: SetInt.self)(m, s, 1)   // right-to-left
        }

        // search row (custom view)
        if let box = make("NSView", frame: CGRect(x: 0, y: 0, width: 300, height: 36)),
           let sf = make("NSSearchField", frame: CGRect(x: 10, y: 6, width: 280, height: 24)) {
            sf.setValue("חיפוש זמר, שיר או אלבום", forKey: "placeholderString")
            // right-to-left like the approved design: text and placeholder start on the right
            if sf.responds(to: NSSelectorFromString("setBaseWritingDirection:")) { sf.setValue(1, forKey: "baseWritingDirection") }
            if sf.responds(to: NSSelectorFromString("setAlignment:")) { sf.setValue(4, forKey: "alignment") }   // natural (follows RTL)
            if sf.responds(to: NSSelectorFromString("setUserInterfaceLayoutDirection:")) { sf.setValue(1, forKey: "userInterfaceLayoutDirection") }
            sf.setValue(false, forKey: "sendsWholeSearchString")
            if sf.responds(to: NSSelectorFromString("setSendsSearchStringImmediately:")) { sf.setValue(true, forKey: "sendsSearchStringImmediately") }
            setAction(sf, "searchChanged:")
            _ = box.perform(NSSelectorFromString("addSubview:"), with: sf)
            let row = itemCls.init()
            row.setValue(box, forKey: "view")
            _ = m.perform(NSSelectorFromString("addItem:"), with: row)
            field = sf
            NotificationCenter.default.addObserver(forName: NSNotification.Name("NSControlTextDidChangeNotification"), object: sf, queue: nil) { [weak self] _ in self?.searchChanged(nil) }
            // Enter in the field: open the first result, or the studio search for the text
            NotificationCenter.default.addObserver(forName: NSNotification.Name("NSControlTextDidEndEditingNotification"), object: sf, queue: nil) { [weak self] n in
                if let mv = (n.userInfo?["NSTextMovement"] as? Int), mv == 0x10 { self?.doSearch(nil) }
            }
        }
        let entries: [(String, String)] = [("שיר חדש…", "newSong:"), ("גרסה חדשה…", "newVersion:"), ("אלבום חדש…", "newAlbum:"), ("אמן חדש…", "newArtist:"), ("-", ""), ("הערות ועדכונים", "openUpdates:")]
        for (title, action) in entries {
            let mi: NSObject
            if title == "-" {
                guard let sep = itemCls.perform(NSSelectorFromString("separatorItem"))?.takeUnretainedValue() as? NSObject else { continue }
                mi = sep
            } else {
                mi = itemCls.init()
                mi.setValue(title, forKey: "title")
                setAction(mi, action)
                if action == "openUpdates:" { notesItem = mi }
            }
            _ = m.perform(NSSelectorFromString("addItem:"), with: mi)
        }
        m.setValue(self, forKey: "delegate")
        menu = m
        item.setValue(m, forKey: "menu")
        MenuBarExtra.keepRunningWithoutWindows()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { MenuBarExtra.hideInsteadOfClose() }
        if !ProcessInfo.processInfo.arguments.contains("--ep-selftest") { registerLoginItemOnce() }
        selfTestIfAsked()
        status = "ok" + (item.responds(to: NSSelectorFromString("isVisible")) && (item.value(forKey: "visible") as? Bool) == false ? "-hidden" : "") + (button == nil ? "-nobutton" : "")

        poll = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.refreshUnread() }
        RunLoop.main.add(poll!, forMode: .common)
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.refreshUnread() }
    }

    // NSMenuDelegate (found by selector)
    @objc func menuWillOpen(_ m: AnyObject) {
        field?.setValue("", forKey: "stringValue")
        if !resultItems.isEmpty { showResults([]) }
        let t = Timer(timeInterval: 0.0, repeats: false) { [weak self] _ in
            guard let f = self?.field, let w = f.value(forKey: "window") as? NSObject else { return }
            _ = w.perform(NSSelectorFromString("makeFirstResponder:"), with: f)
        }
        RunLoop.main.add(t, forMode: .common)
    }

    @objc func menuDidClose(_ m: AnyObject) { refreshUnread() }

    // ── unread count → red dot + badge ──
    private func refreshUnread() {
        let js = "(function(){try{var n=window.studioUnreadCount?Number(window.studioUnreadCount()):0;return isFinite(n)&&n>0?Math.floor(n):0}catch(e){return 0}})()"
        vc?.webView?.evaluateJavaScript(js) { [weak self] r, _ in
            guard let self = self else { return }
            self.unread = (r as? NSNumber)?.intValue ?? 0
            self.updateIcon(); self.updateBadge()
        }
    }
    private func updateBadge() {
        guard let mi = notesItem else { return }
        if let bc = NSClassFromString("NSMenuItemBadge") as? NSObject.Type, mi.responds(to: NSSelectorFromString("setBadge:")) {
            if unread > 0, let a = bc.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject {
                typealias CountInit = @convention(c) (AnyObject, Selector, Int) -> Unmanaged<AnyObject>
                let s = NSSelectorFromString("initWithCount:")
                let b = unsafeBitCast(a.method(for: s), to: CountInit.self)(a, s, unread).takeRetainedValue()
                _ = mi.perform(NSSelectorFromString("setBadge:"), with: b)
            } else { _ = mi.perform(NSSelectorFromString("setBadge:"), with: nil) }
            mi.setValue("הערות ועדכונים", forKey: "title")
        } else {
            mi.setValue(unread > 0 ? "הערות ועדכונים  (\(unread))" : "הערות ועדכונים", forKey: "title")
        }
    }
    private func updateIcon() {
        guard let button = button else { return }
        let dark = ((button.value(forKeyPath: "effectiveAppearance.name") as? String) ?? "").contains("Dark")
        let key = unread > 0 ? (dark ? "dot-d" : "dot-l") : "plain"
        if key == lastIconKey { return }
        lastIconKey = key
        let size = CGSize(width: 22, height: 16)
        let fmt = UIGraphicsImageRendererFormat(); fmt.scale = 2
        let png = UIGraphicsImageRenderer(size: size, format: fmt).pngData { _ in
            let color: UIColor = unread > 0 ? (dark ? .white : .black) : .black
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 12.5, weight: .bold), .foregroundColor: color, .kern: -0.4]
            let s = NSAttributedString(string: "EP", attributes: attrs)
            let w = s.size()
            s.draw(at: CGPoint(x: (size.width - w.width) / 2 - (unread > 0 ? 1.5 : 0), y: (size.height - w.height) / 2))
            if unread > 0 {
                UIColor(red: 1, green: 0.353, blue: 0.373, alpha: 1).setFill()
                UIBezierPath(ovalIn: CGRect(x: size.width - 5.5, y: 0.5, width: 5, height: 5)).fill()
            }
        }
        guard let imgCls = NSClassFromString("NSImage") as? NSObject.Type,
              let a = imgCls.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
              let img = a.perform(NSSelectorFromString("initWithData:"), with: png)?.takeRetainedValue() as? NSObject else {
            button.setValue("EP", forKey: "title"); return
        }
        let ss = NSSelectorFromString("setSize:")
        unsafeBitCast(img.method(for: ss), to: SetSize.self)(img, ss, size)
        img.setValue(unread == 0, forKey: "template")   // template = follows light/dark; with the red dot we draw the right color ourselves
        button.setValue(img, forKey: "image")
    }

    // ── live search results inside the menu (rows right under the search field) ──
    struct Hit { let type: String; let title: String; let subtitle: String; let url: String; var image: String = "" }
    private var resultItems: [NSObject] = []
    private var hits: [Hit] = []
    private var searchSeq = 0
    // Everything below runs while the menu is open (event-tracking run-loop mode), so timers and callbacks
    // are scheduled in .common modes, and the sign-in cookies are prepared ahead of time (no async cookie
    // read while typing).
    private var debounce: Timer?
    var cookieHeader: [String: String] = [:]
    var lastSearchStatus = "none"
    private func onMain(_ f: @escaping () -> Void) { RunLoop.main.perform(inModes: [.common], block: f); CFRunLoopWakeUp(CFRunLoopGetMain()) }
    @objc func searchChanged(_ sender: Any?) {
        let q = ((field?.value(forKey: "stringValue") as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        searchSeq += 1; let seq = searchSeq
        debounce?.invalidate()
        if q.count < 2 { showResults([]); return }
        let t = Timer(timeInterval: 0.25, repeats: false) { [weak self] _ in
            guard let self = self, seq == self.searchSeq else { return }
            self.fetchHits(q) { list in if seq == self.searchSeq { self.showResults(list) } }
        }
        RunLoop.main.add(t, forMode: .common); debounce = t
    }
    var origin: String {
        let o = UserDefaults.standard.string(forKey: "ep_origin") ?? ""
        return o.isEmpty ? "https://www.eliorravid.com" : o
    }
    // refreshed every few seconds from the web view's own cookie store (called by the view controller)
    func refreshCookies(from store: WKHTTPCookieStore) {
        guard let host = URL(string: origin)?.host else { return }
        store.getAllCookies { [weak self] cookies in
            let mine = cookies.filter { c in let d = c.domain.hasPrefix(".") ? String(c.domain.dropFirst()) : c.domain; return host == d || host.hasSuffix("." + d) }
            self?.cookieHeader = HTTPCookie.requestHeaderFields(with: mine)
        }
    }
    // GET <origin>/api/studio/search?q=… with the app's own sign-in cookies → [{type,title,subtitle,url}] (or {results:[…]})
    private func fetchHits(_ q: String, done: @escaping ([Hit]) -> Void) {
        guard let base = URL(string: origin), var c = URLComponents(url: base.appendingPathComponent("/api/studio/search"), resolvingAgainstBaseURL: false) else { done([]); return }
        c.queryItems = [URLQueryItem(name: "q", value: q)]
        guard let url = c.url else { done([]); return }
        var req = URLRequest(url: url, timeoutInterval: 6)
        cookieHeader.forEach { req.setValue($0.value, forHTTPHeaderField: $0.key) }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpShouldHandleCookies = false
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
            var out: [Hit] = []
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200, let data = data, let any = try? JSONSerialization.jsonObject(with: data),
               let arr = (any as? [[String: Any]]) ?? ((any as? [String: Any])?["results"] as? [[String: Any]]) {
                for d in arr.prefix(10) {
                    let u = (d["url"] as? String) ?? ""
                    guard !u.isEmpty else { continue }
                    out.append(Hit(type: (d["type"] as? String) ?? "", title: (d["title"] as? String) ?? "", subtitle: (d["subtitle"] as? String) ?? "", url: u, image: (d["image"] as? String) ?? ""))
                }
            }
            let status = "http=\(code) results=\(out.count) cookies=\(self?.cookieHeader.isEmpty == false ? "yes" : "no")" + (err != nil ? " err" : "")
            self?.onMain { self?.lastSearchStatus = status; epDiag("search " + status); done(out) }
        }.resume()
    }
    private func showResults(_ list: [Hit]) {
        guard let m = menu, let itemCls = NSClassFromString("NSMenuItem") as? NSObject.Type else { return }
        for it in resultItems { _ = m.perform(NSSelectorFromString("removeItem:"), with: it) }
        resultItems.removeAll(); hits = list
        guard !list.isEmpty else { return }
        let groups: [(String, String, String)] = [("song", "שירים", "music.note"), ("artist", "אמנים", "person.crop.circle"), ("album", "אלבומים", "square.stack")]
        var idx = 1   // right after the search row
        func insert(_ o: NSObject) {
            typealias InsFn = @convention(c) (AnyObject, Selector, AnyObject, Int) -> Void
            let sel = NSSelectorFromString("insertItem:atIndex:")
            unsafeBitCast(m.method(for: sel), to: InsFn.self)(m, sel, o, idx); idx += 1; resultItems.append(o)
        }
        let known = Set(groups.map { $0.0 })
        let all = groups + [("other", "עוד", "magnifyingglass")]
        for (type, label, symbol) in all {
            let part = list.enumerated().filter { type == "other" ? !known.contains($0.element.type) : $0.element.type == type }
            if part.isEmpty { continue }
            let head: NSObject
            if let h = itemCls.perform(NSSelectorFromString("sectionHeaderWithTitle:"), with: label)?.takeUnretainedValue() as? NSObject { head = h }
            else { head = itemCls.init(); head.setValue(label, forKey: "title"); head.setValue(false, forKey: "enabled") }
            insert(head)
            for (i, h) in part {
                let mi = itemCls.init()
                mi.setValue(h.title.count > 38 ? String(h.title.prefix(37)) + "…" : h.title, forKey: "title")
                if mi.responds(to: NSSelectorFromString("setSubtitle:")), !h.subtitle.isEmpty { mi.setValue(h.subtitle, forKey: "subtitle") }
                if let imgCls = NSClassFromString("NSImage") as? NSObject.Type,
                   let img = imgCls.perform(NSSelectorFromString("imageWithSystemSymbolName:accessibilityDescription:"), with: symbol, with: label)?.takeUnretainedValue() as? NSObject { mi.setValue(img, forKey: "image") }
                mi.setValue(i, forKey: "tag")
                setAction(mi, "openHit:")
                if !h.image.isEmpty { loadThumb(h.image, round: h.type == "artist", into: mi) }
                insert(mi)
            }
        }
        if let sep = itemCls.perform(NSSelectorFromString("separatorItem"))?.takeUnretainedValue() as? NSObject { insert(sep) }
    }
    // ── photos next to results (artist: circle; song/album: rounded square), cached per URL ──
    private var thumbCache: [String: NSObject] = [:]
    var thumbsShown = 0
    private func loadThumb(_ raw: String, round: Bool, into item: NSObject) {
        guard let url = URL(string: raw, relativeTo: URL(string: origin))?.absoluteURL else { return }
        let key = url.absoluteString + (round ? "#r" : "#s")
        if let img = thumbCache[key] { item.setValue(img, forKey: "image"); thumbsShown += 1; return }
        var req = URLRequest(url: url, timeoutInterval: 6)
        if url.host == URL(string: origin)?.host { cookieHeader.forEach { req.setValue($0.value, forHTTPHeaderField: $0.key) } }
        req.httpShouldHandleCookies = false
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self, (resp as? HTTPURLResponse)?.statusCode == 200, let data = data, let src = UIImage(data: data) else { return }
            let side: CGFloat = 40
            let fmt = UIGraphicsImageRendererFormat(); fmt.scale = 2
            let png = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: fmt).pngData { _ in
                let r = CGRect(x: 0, y: 0, width: side, height: side)
                UIBezierPath(roundedRect: r, cornerRadius: 9).addClip()   // rounded square for all, like the studio admin
                // aspect-fill
                let s = max(side / src.size.width, side / src.size.height)
                let w = src.size.width * s, h = src.size.height * s
                src.draw(in: CGRect(x: (side - w) / 2, y: (side - h) / 2, width: w, height: h))
            }
            self.onMain {
                guard let imgCls = NSClassFromString("NSImage") as? NSObject.Type,
                      let a = imgCls.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() as? NSObject,
                      let img = a.perform(NSSelectorFromString("initWithData:"), with: png)?.takeRetainedValue() as? NSObject else { return }
                let ss = NSSelectorFromString("setSize:")
                unsafeBitCast(img.method(for: ss), to: SetSize.self)(img, ss, CGSize(width: side, height: side))
                self.thumbCache[key] = img
                item.setValue(img, forKey: "image"); self.thumbsShown += 1
            }
        }.resume()
    }
    @objc func openHit(_ sender: Any?) {
        guard let o = sender as? NSObject, let i = o.value(forKey: "tag") as? Int else { return }
        openHitIndex(i)
    }
    private func openHitIndex(_ i: Int) {
        guard hits.indices.contains(i) else { return }
        let u = hits[i].url.replacingOccurrences(of: "\\", with: "").replacingOccurrences(of: "'", with: "%27")
        perform(js: "location.href=new URL('\(u)', location.origin).href;true", path: u.hasPrefix("/") ? u : nil)
    }

    // ── actions ──
    // Each action works with or without an open window: with a window it runs in the page right away;
    // after the window was closed it opens a new one and the page opens the path once it has loaded.
    @objc func doSearch(_ sender: Any?) {
        let q = ((field?.value(forKey: "stringValue") as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        _ = menu?.perform(NSSelectorFromString("cancelTracking"))
        if !hits.isEmpty { openHitIndex(0); return }
        guard !q.isEmpty, let data = try? JSONSerialization.data(withJSONObject: [q]), let arr = String(data: data, encoding: .utf8) else { return }
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        perform(js: "(function(q){if(window.studioSearch){window.studioSearch(q);}else{location.href=location.origin+'/studio?q='+encodeURIComponent(q);}})(\(arr)[0]);true", path: "/studio?q=" + enc)
    }
    @objc func newSong(_ sender: Any?) { go("song") }
    @objc func newVersion(_ sender: Any?) { go("version") }
    @objc func newAlbum(_ sender: Any?) { go("album") }
    @objc func newArtist(_ sender: Any?) { go("artist") }
    @objc func openUpdates(_ sender: Any?) {
        perform(js: "(function(){if(window.studioOpenUpdates){window.studioOpenUpdates();}else{location.href=location.origin+'/studio?view=updates';}})();true", path: "/studio?view=updates")
    }
    @objc func openApp(_ sender: Any?) { perform(js: nil, path: nil) }

    private func hasWindow() -> Bool {
        guard let st = vc?.view.window?.windowScene?.activationState, st == .foregroundActive || st == .foregroundInactive else { return false }
        return anyVisibleAppWindow()
    }
    private func anyVisibleAppWindow() -> Bool {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let ws = app.value(forKey: "windows") as? [NSObject] else { return true }
        return ws.contains { w in
            let wc = NSStringFromClass(type(of: w))
            return !wc.contains("StatusBar") && !wc.contains("Menu") && (w.value(forKey: "visible") as? Bool) == true && (w.value(forKey: "delegate") as? NSObject).map { MenuBarExtra.hideClasses.contains(NSStringFromClass(object_getClass($0)!)) } == true
        }
    }
    private func perform(js: String?, path: String?) {
        activate()
        if hasWindow() { if let js = js { run(js) }; return }
        // window hidden (closed with the red button): the page is still loaded — show it and act right away
        if showHiddenWindow() {
            if let js = js { run(js) }
            return
        }
        if let p = path { UserDefaults.standard.set(p, forKey: "ep_pending_url") }
        openWindow()
    }
    // Closing the window (red button / ⌘W) hides it instead of destroying it: the studio stays loaded and
    // comes back instantly from the menu-bar icon or the Dock. ⌘Q still quits (it does not go through here).
    private static var hideClasses = Set<String>()
    static func hideInsteadOfClose() {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let ws = app.value(forKey: "windows") as? [NSObject] else { return }
        let sel = NSSelectorFromString("windowShouldClose:")
        for w in ws {
            let wc = NSStringFromClass(type(of: w)); if wc.contains("StatusBar") || wc.contains("Menu") { continue }
            guard let d = w.value(forKey: "delegate") as? NSObject, let cls: AnyClass = object_getClass(d) else { continue }
            let name = NSStringFromClass(cls); if hideClasses.contains(name) { continue }
            let block: @convention(block) (AnyObject, AnyObject?) -> Bool = { _, sender in
                if let win = sender as? NSObject { _ = win.perform(NSSelectorFromString("orderOut:"), with: nil) }
                epDiag("window hidden instead of closed")
                return false
            }
            let imp = imp_implementationWithBlock(block)
            if class_getInstanceMethod(cls, sel) != nil { class_replaceMethod(cls, sel, imp, "c@:@") } else { class_addMethod(cls, sel, imp, "c@:@") }
            hideClasses.insert(name)
            epDiag("hide-on-close installed on " + name)
        }
    }
    private func showHiddenWindow() -> Bool {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let ws = app.value(forKey: "windows") as? [NSObject] else { return false }
        for w in ws {
            let wc = NSStringFromClass(type(of: w)); if wc.contains("StatusBar") || wc.contains("Menu") || wc.contains("Popup") { continue }
            guard (w.value(forKey: "visible") as? Bool) == false, w.value(forKey: "delegate") != nil,
                  let d = w.value(forKey: "delegate") as? NSObject, let cls: AnyClass = object_getClass(d), MenuBarExtra.hideClasses.contains(NSStringFromClass(cls)) else { continue }
            _ = w.perform(NSSelectorFromString("makeKeyAndOrderFront:"), with: nil)
            epDiag("hidden window shown")
            return true
        }
        return false
    }
    func openWindow() {
        activate()
        if showHiddenWindow() { return }
        let app = UIApplication.shared
        epDiag("openWindow scenes=\(app.connectedScenes.count) states=" + app.connectedScenes.map { "\($0.activationState.rawValue)" }.joined(separator: ","))
        if let ws = app.connectedScenes.first(where: { $0 is UIWindowScene }) {
            app.requestSceneSessionActivation(ws.session, userActivity: nil, options: nil, errorHandler: nil)
        } else {
            app.requestSceneSessionActivation(nil, userActivity: nil, options: nil, errorHandler: { e in epDiag("reopen error " + e.localizedDescription) })
        }
    }

    private func activate() {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject else { return }
        let sel = NSSelectorFromString("activateIgnoringOtherApps:")
        typealias ActivateFn = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(app.method(for: sel), to: ActivateFn.self)(app, sel, true)
    }
    private func run(_ js: String) { vc?.webView?.evaluateJavaScript(js, completionHandler: nil) }
    private func go(_ kind: String) {
        perform(js: "(function(k){if(window.studioNew){window.studioNew(k);}else{location.href=location.origin+'/studio?new='+k;}})('\(kind)');true", path: "/studio?new=" + kind)
    }

    // CI self-test (launch argument --ep-selftest): close the window, check the app is still running,
    // reopen it from the menu-bar action, check a fresh window with the bridge is up, then quit.
    private func selfTestIfAsked() {
        guard ProcessInfo.processInfo.arguments.contains("--ep-selftest") else { return }
        func wins() -> String {
            let w = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }.filter { !$0.isHidden }
            return "\(w.count) [" + w.map { $0.rootViewController.map { String(describing: type(of: $0)) } ?? "nil" }.joined(separator: ",") + "]"
        }
        // live search with the menu OPEN (event-tracking mode), against a local mock of /api/studio/search
        if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ep-origin=") }) {
            UserDefaults.standard.set(String(arg.dropFirst("--ep-origin=".count)), forKey: "ep_origin")
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                self.cookieHeader = ["Cookie": "selftest=1"]
                let t1 = Timer(timeInterval: 1.0, repeats: false) { _ in
                    let isKey = (self.field?.value(forKey: "window") as? NSObject).flatMap { $0.value(forKey: "keyWindow") as? Bool } ?? false
                    epDiag("selftest menu open, search window key=\(isKey)")
                    self.field?.setValue("ab", forKey: "stringValue")
                    NotificationCenter.default.post(name: NSNotification.Name("NSControlTextDidChangeNotification"), object: self.field)
                }
                let t2 = Timer(timeInterval: 12.0, repeats: false) { _ in
                    epDiag("selftest live results rows=\(self.resultItems.count) hits=\(self.hits.count) photos=\(self.thumbsShown) " + self.lastSearchStatus)
                    _ = self.menu?.perform(NSSelectorFromString("cancelTracking"))
                }
                RunLoop.main.add(t1, forMode: .common); RunLoop.main.add(t2, forMode: .common)
                _ = self.button?.perform(NSSelectorFromString("performClick:"), with: nil)   // opens the menu (blocks while it is open)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 24) {
            epDiag("selftest before-close windows=" + wins())
            // results rows inside the menu (sample data, no network)
            self.showResults([Hit(type: "song", title: "a", subtitle: "s", url: "/studio"), Hit(type: "artist", title: "b", subtitle: "", url: "/studio")])
            epDiag("selftest result rows=\(self.resultItems.count)")
            self.showResults([])
            MenuBarExtra.closeAllWindows()
        }
        // a search result chosen while the window is hidden: must land on the target at once (no home screen)
        DispatchQueue.main.asyncAfter(deadline: .now() + 28) {
            self.hits = [Hit(type: "song", title: "t", subtitle: "", url: "/studio?ep_selftest=1")]
            let t0 = Date(); self.openHitIndex(0)
            func check(_ n: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    let q = self.vc?.webView?.url?.query ?? ""
                    if q.contains("ep_selftest=1") || n > 40 { epDiag(String(format: "selftest result-from-hidden landed=%@ after %.2fs", q.contains("ep_selftest=1") ? "yes" : "no", Date().timeIntervalSince(t0))) }
                    else { check(n + 1) }
                }
            }
            check(0)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 34) {
            epDiag("selftest after-close alive=yes windows=" + wins() + " vcAlive=" + (self.vc != nil ? "yes" : "no") + " statusItem=" + (self.statusItem != nil ? "yes" : "no"))
            self.openApp(nil)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 44) {
            epDiag("selftest after-reopen windows=" + wins())
            self.vc?.webView?.evaluateJavaScript("location.host+'|push='+!!(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.push)+'|studioNew='+(typeof window.studioNew)+'|studioOpenUpdates='+(typeof window.studioOpenUpdates)+'|studioSearch='+(typeof window.studioSearch)") { r, _ in
                epDiag("selftest page " + ((r as? String) ?? "nil"))
            }
        }
        // heartbeat from a background thread: shows whether the main thread is still responsive
        DispatchQueue.global().async {
            var k = 0
            while k < 30 { k += 1; Thread.sleep(forTimeInterval: 5)
                let sem = DispatchSemaphore(value: 0); DispatchQueue.main.async { sem.signal() }
                epDiag("selftest heartbeat \(k * 5)s main=" + (sem.wait(timeout: .now() + 2) == .success ? "ok" : "BLOCKED"))
            }
        }
        // 1) the window CLOSED: close, choose "album", the new window should land on it
        DispatchQueue.main.asyncAfter(deadline: .now() + 46) { MenuBarExtra.closeAllWindows() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 50) { epDiag("selftest 2nd close: alive windows=" + wins()) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 52) { self.newAlbum(nil) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 72) {
            let u = self.vc?.webView?.url; epDiag("selftest action album closed-window → " + (u?.path ?? "") + "?" + (u?.query ?? "") + " windows=" + wins())
        }
        // 2) each action with the window OPEN
        let acts: [(String, () -> Void)] = [("song", { self.newSong(nil) }), ("artist", { self.newArtist(nil) }), ("updates", { self.openUpdates(nil) })]
        for (i, a) in acts.enumerated() {
            let at = 76.0 + Double(i) * 8
            DispatchQueue.main.asyncAfter(deadline: .now() + at) { epDiag("selftest action \(a.0) start"); a.1() }
            DispatchQueue.main.asyncAfter(deadline: .now() + at + 6) {
                let u = self.vc?.webView?.url; epDiag("selftest action \(a.0) open-window → " + (u?.path ?? "") + "?" + (u?.query ?? ""))
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 104) { epDiag("selftest done"); exit(0) }
    }

    static func closeAllWindows() {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let ws = app.value(forKey: "windows") as? [NSObject] else { return }
        var n = 0, names: [String] = []
        for w in ws where (w.value(forKey: "visible") as? Bool) == true && w.responds(to: NSSelectorFromString("performClose:")) {
            let c = NSStringFromClass(type(of: w))
            let dc = (w.value(forKey: "delegate") as? NSObject).map { NSStringFromClass(type(of: $0)) } ?? "-"
            names.append(c + "/" + dc)
            guard dc.contains("SceneWindowController") else { continue }   // only the app's main window(s), like the red button
            _ = w.perform(NSSelectorFromString("performClose:"), with: nil); n += 1
        }
        epDiag("selftest closed \(n) window(s) of " + names.joined(separator: ", "))
    }

    // ── stay alive after the last window closes (the menu-bar icon stays and reopens the window) ──
    static func keepRunningWithoutWindows() {
        // macOS quietly terminates window-less apps ("automatic"/"sudden" termination) — opt out, so the
        // menu-bar icon keeps working after the last window is closed.
        let pi = ProcessInfo.processInfo
        if pi.responds(to: NSSelectorFromString("disableAutomaticTermination:")) { _ = pi.perform(NSSelectorFromString("disableAutomaticTermination:"), with: "Elior Projects menu bar") }
        if pi.responds(to: NSSelectorFromString("disableSuddenTermination")) { _ = pi.perform(NSSelectorFromString("disableSuddenTermination")) }
        epDiag("keepAlive: automatic/sudden termination disabled")
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject,
              let del = app.value(forKey: "delegate") as? NSObject else { epDiag("keepAlive: no app delegate"); return }
        let sel = NSSelectorFromString("applicationShouldTerminateAfterLastWindowClosed:")
        let block: @convention(block) (AnyObject, AnyObject?) -> Bool = { _, _ in false }
        let imp = imp_implementationWithBlock(block)
        let cls: AnyClass = object_getClass(del)!
        if class_getInstanceMethod(cls, sel) != nil { class_replaceMethod(cls, sel, imp, "c@:@") } else { class_addMethod(cls, sel, imp, "c@:@") }
        epDiag("keepAlive: set on \(NSStringFromClass(cls))")
    }

    // ── open at login (macOS Login Items; the user can turn it off in System Settings ▸ General ▸ Login Items) ──
    var loginItem = "unknown"
    func registerLoginItemOnce() {
        _ = dlopen("/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement", RTLD_NOW)
        guard let cls = NSClassFromString("SMAppService") as? NSObject.Type,
              let svc = cls.perform(NSSelectorFromString("mainAppService"))?.takeUnretainedValue() as? NSObject else { loginItem = "unavailable"; epDiag("loginItem unavailable"); return }
        let key = "ep_login_item_registered"
        if !UserDefaults.standard.bool(forKey: key) {
            typealias RegFn = @convention(c) (AnyObject, Selector, OpaquePointer?) -> Bool
            let sel = NSSelectorFromString("registerAndReturnError:")
            let ok = unsafeBitCast(svc.method(for: sel), to: RegFn.self)(svc, sel, nil)
            UserDefaults.standard.set(true, forKey: key)   // only once: if he turns it off, we leave it off
            epDiag("loginItem register ok=\(ok)")
        }
        let st = (svc.value(forKey: "status") as? Int) ?? -1
        loginItem = ["notRegistered", "enabled", "requiresApproval", "notFound"].indices.contains(st) ? ["notRegistered", "enabled", "requiresApproval", "notFound"][st] : "\(st)"
        epDiag("loginItem status=" + loginItem)
    }
}
#endif


// WKUserContentController keeps a strong reference to its handler — a small proxy avoids a retain cycle.
final class PushMessageProxy: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: ProjectsViewController?
    init(owner: ProjectsViewController) { self.owner = owner }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard let o = owner else { replyHandler(["ok": false, "reason": "not ready"], nil); return }
        var done = false
        o.handlePushMessage(message.body) { r in if !done { done = true; replyHandler(r, nil) } }
    }
}
