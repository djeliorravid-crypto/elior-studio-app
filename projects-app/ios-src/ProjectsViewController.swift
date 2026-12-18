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

@objc(ProjectsViewController)
class ProjectsViewController: CAPBridgeViewController, UIDropInteractionDelegate {
    private var dropInteraction: UIDropInteraction?
    private var timer: Timer?

    // The push bridge must exist BEFORE the first page loads, or the page never sees it and hides its
    // "enable notifications" button. Installing it in the web view's configuration guarantees that,
    // and a tiny script tells the page up front that native push is available.
    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let c = super.webViewConfiguration(for: instanceConfiguration)
        // reply-capable handler: postMessage(...) returns a promise with {ok, token, environment} or {ok:false, reason}
        c.userContentController.addScriptMessageHandler(PushMessageProxy(owner: self), contentWorld: .page, name: "push")
        #if targetEnvironment(macCatalyst)
        let plat = "mac"
        #else
        let plat = "ios"
        #endif
        c.userContentController.addUserScript(WKUserScript(source: "window.studioNativePush={available:true,platform:'\(plat)'};", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        return c
    }

    override open func capacitorDidLoad() {
        // WebKit recreates its content view lazily; keep our interaction in charge.
        timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in self?.installDrop() }
        installDrop()
        #if targetEnvironment(macCatalyst)
        MenuBarExtra.shared.install(vc: self)
        #endif
        NotificationCenter.default.addObserver(forName: .epPushToken, object: nil, queue: .main) { [weak self] _ in self?.registerPush() }
        NotificationCenter.default.addObserver(forName: .epPushError, object: nil, queue: .main) { [weak self] _ in self?.pushFailed() }
        NotificationCenter.default.addObserver(forName: .epOpenURL, object: nil, queue: .main) { [weak self] _ in self?.openPendingURL() }
        pushTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in self?.openPendingURL() }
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
        webView?.evaluateJavaScript("window.studioNativePushToken && window.studioNativePushToken('\(token)','\(pushEnv)'); window.dispatchEvent(new CustomEvent('studio-native-push',{detail:{ok:true,token:'\(token)',environment:'\(pushEnv)'}})); true", completionHandler: nil)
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
        guard let wv = webView, let u = UserDefaults.standard.string(forKey: "ep_pending_url") else { return }
        guard let host = wv.url?.host, !host.hasSuffix("github.io") else { return }   // wait until the platform page is up
        UserDefaults.standard.removeObject(forKey: "ep_pending_url")
        // only same-site paths or the platform's own hosts
        let ok = u.hasPrefix("/") || u.contains("eliorprojects.com") || u.contains("eliorravid.com") || u.contains("up.railway.app")
        guard ok else { return }
        let esc = u.replacingOccurrences(of: "\\", with: "").replacingOccurrences(of: "'", with: "")
        wv.evaluateJavaScript("location.href = new URL('\(esc)', location.origin).href; true", completionHandler: nil)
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
// A sound-wave icon by the clock with: אמן חדש · שיר חדש · אלבום חדש · פתיחת Elior Projects.
// Catalyst can't import AppKit, so NSStatusBar / NSMenu are driven through the
// Objective-C runtime. Each item brings the app forward and asks the page to
// open the matching "new" form: window.studioNew(kind) if the page has it,
// otherwise /studio?new=<kind>.
final class MenuBarExtra: NSObject {
    static let shared = MenuBarExtra()
    weak var vc: ProjectsViewController?
    private var statusItem: NSObject?
    private var menu: NSObject?

    func install(vc: ProjectsViewController) {
        self.vc = vc
        guard statusItem == nil,
              let barCls = NSClassFromString("NSStatusBar") as? NSObject.Type,
              let bar = barCls.perform(NSSelectorFromString("systemStatusBar"))?.takeUnretainedValue() as? NSObject else { return }
        let lenSel = NSSelectorFromString("statusItemWithLength:")
        typealias StatusItemFn = @convention(c) (AnyObject, Selector, CGFloat) -> Unmanaged<AnyObject>
        let makeItem = unsafeBitCast(bar.method(for: lenSel), to: StatusItemFn.self)
        guard let item = makeItem(bar, lenSel, -1).takeUnretainedValue() as? NSObject else { return }
        statusItem = item
        if let button = item.value(forKey: "button") as? NSObject {
            if let imgCls = NSClassFromString("NSImage") as? NSObject.Type,
               let img = imgCls.perform(NSSelectorFromString("imageWithSystemSymbolName:accessibilityDescription:"), with: "waveform", with: "Elior Projects")?.takeUnretainedValue() as? NSObject {
                img.setValue(true, forKey: "template")
                button.setValue(img, forKey: "image")
            } else {
                button.setValue("EP", forKey: "title")
            }
        }
        guard let menuCls = NSClassFromString("NSMenu") as? NSObject.Type,
              let itemCls = NSClassFromString("NSMenuItem") as? NSObject.Type else { return }
        let m = menuCls.init()
        let entries: [(String, String)] = [("אמן חדש", "newArtist:"), ("שיר חדש", "newSong:"), ("אלבום חדש", "newAlbum:"), ("-", ""), ("פתיחת Elior Projects", "openApp:")]
        typealias SetActionFn = @convention(c) (AnyObject, Selector, Selector) -> Void
        for (title, action) in entries {
            let mi: NSObject
            if title == "-" {
                guard let sep = itemCls.perform(NSSelectorFromString("separatorItem"))?.takeUnretainedValue() as? NSObject else { continue }
                mi = sep
            } else {
                mi = itemCls.init()
                mi.setValue(title, forKey: "title")
                let setAction = NSSelectorFromString("setAction:")
                unsafeBitCast(mi.method(for: setAction), to: SetActionFn.self)(mi, setAction, NSSelectorFromString(action))
                mi.setValue(self, forKey: "target")
            }
            _ = m.perform(NSSelectorFromString("addItem:"), with: mi)
        }
        menu = m
        item.setValue(m, forKey: "menu")
    }

    @objc func newArtist(_ sender: Any?) { go("artist") }
    @objc func newSong(_ sender: Any?) { go("song") }
    @objc func newAlbum(_ sender: Any?) { go("album") }
    @objc func openApp(_ sender: Any?) { activate() }

    private func activate() {
        guard let appCls = NSClassFromString("NSApplication") as? NSObject.Type,
              let app = appCls.perform(NSSelectorFromString("sharedApplication"))?.takeUnretainedValue() as? NSObject else { return }
        let sel = NSSelectorFromString("activateIgnoringOtherApps:")
        typealias ActivateFn = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(app.method(for: sel), to: ActivateFn.self)(app, sel, true)
    }

    private func go(_ kind: String) {
        activate()
        let js = "(function(k){if(window.studioNew){window.studioNew(k);}else{location.href=location.origin+'/studio?new='+k;}})('\(kind)');true"
        vc?.webView?.evaluateJavaScript(js, completionHandler: nil)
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
