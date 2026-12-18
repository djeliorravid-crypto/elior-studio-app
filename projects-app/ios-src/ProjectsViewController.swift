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

@objc(ProjectsViewController)
class ProjectsViewController: CAPBridgeViewController, UIDropInteractionDelegate {
    private var dropInteraction: UIDropInteraction?
    private var timer: Timer?

    override open func capacitorDidLoad() {
        // WebKit recreates its content view lazily; keep our interaction in charge.
        timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in self?.installDrop() }
        installDrop()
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
