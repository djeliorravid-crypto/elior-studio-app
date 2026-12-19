// Elior Projects — scene delegate (replaces the Capacitor template's SceneDelegate.swift).
import UIKit
import Capacitor

// One window per scene, created in code with ProjectsViewController (no storyboard — the storyboard route
// fell back to Capacitor's plain CAPBridgeViewController, so none of the app's own code ran).
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: ws)
        w.rootViewController = ProjectsViewController()
        window = w
        (UIApplication.shared.delegate as? AppDelegate)?.window = w
        w.makeKeyAndVisible()
        epDiag("scene window created")
        #if targetEnvironment(macCatalyst)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { MenuBarExtra.hideInsteadOfClose() }
        #endif
    }
    func sceneDidDisconnect(_ scene: UIScene) { epDiag("scene disconnected") }
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for c in URLContexts { _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: c.url, options: [:]) }
    }
}
