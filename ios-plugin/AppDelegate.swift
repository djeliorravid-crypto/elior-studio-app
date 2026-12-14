// Custom AppDelegate — replaces the boilerplate one Capacitor
// generates with `cap add ios`. Adds two iOS lifecycle handlers
// for quick actions (the long-press-on-icon shortcuts declared
// in Info.plist):
//
//   • application(didFinishLaunchingWithOptions:)
//     COLD launch via shortcut: stash the type in standard
//     UserDefaults so the JS layer can pick it up on startup via
//     Capacitor.Plugins.TaskWidgetBridge.consumePendingShortcut().
//
//   • application(performActionFor:completionHandler:)
//     WARM launch via shortcut (app still in memory): post a
//     NotificationCenter notification that BridgeViewController
//     listens for and forwards to JS as a CustomEvent.
//
// All the original Capacitor delegate methods (URL open,
// userActivity) are preserved unchanged.

import UIKit
import Capacitor
import HealthKit

// ── Steps in the background (v710) ──────────────────────────────────
// iOS wakes the app (about once an hour, even when it is closed) when Apple
// Health gets new steps. We read today's total and send just {date: steps}
// to the studio database, so Claude's list_steps stays current without
// opening the app. Only runs once Health access was already granted in the
// app; never asks for anything in the background. Any failure is silent.
final class StepsBackgroundSync {
    static let shared = StepsBackgroundSync()
    private let store = HKHealthStore()
    private var started = false

    func start() {
        guard !started, HKHealthStore.isHealthDataAvailable(),
              let type = HKQuantityType.quantityType(forIdentifier: .stepCount) else { return }
        started = true
        let q = HKObserverQuery(sampleType: type, predicate: nil) { [weak self] _, done, err in
            guard err == nil, let self = self else { done(); return }
            self.pushToday { done() }
        }
        store.execute(q)
        store.enableBackgroundDelivery(for: type, frequency: .hourly) { _, _ in }
    }

    private func pushToday(_ finish: @escaping () -> Void) {
        guard let type = HKQuantityType.quantityType(forIdentifier: .stepCount) else { finish(); return }
        let cal = Calendar.current, now = Date(), start = cal.startOfDay(for: now)
        let pred = HKQuery.predicateForSamples(withStart: start, end: now, options: .strictStartDate)
        let q = HKStatisticsQuery(quantityType: type, quantitySamplePredicate: pred, options: .cumulativeSum) { _, stats, _ in
            let steps = Int((stats?.sumQuantity()?.doubleValue(for: HKUnit.count()) ?? 0).rounded())
            guard steps > 0 else { finish(); return }
            let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd"
            let day = f.string(from: now)
            let body: [String: Any] = [day: ["steps": steps, "at": Int(now.timeIntervalSince1970 * 1000), "via": "bg"]]
            guard let url = URL(string: "https://elior-studio-default-rtdb.firebaseio.com/studio_health/steps.json"),
                  let data = try? JSONSerialization.data(withJSONObject: body) else { finish(); return }
            var req = URLRequest(url: url); req.httpMethod = "PATCH"; req.httpBody = data; req.timeoutInterval = 20
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            URLSession.shared.dataTask(with: req) { _, _, _ in finish() }.resume()
        }
        store.execute(q)
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        if let shortcut = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
            UserDefaults.standard.set(shortcut.type, forKey: "pending_shortcut")
        }
        // must be registered on every launch (incl. the background ones iOS does for Health)
        StepsBackgroundSync.shared.start()
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {}
    func applicationDidEnterBackground(_ application: UIApplication) {}
    func applicationWillEnterForeground(_ application: UIApplication) {}
    func applicationDidBecomeActive(_ application: UIApplication) {}
    func applicationWillTerminate(_ application: UIApplication) {}

    // ── Remote push (APNs) — the Capacitor PushNotifications plugin
    //    listens for these NotificationCenter posts to hand the device
    //    token (or the failure) back to the JS layer. Required
    //    boilerplate per the plugin docs. ──
    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications,
                                        object: deviceToken)
    }

    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications,
                                        object: error)
    }

    func application(_ application: UIApplication,
                     performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        NotificationCenter.default.post(
            name: NSNotification.Name("RavidShortcut"),
            object: nil,
            userInfo: ["type": shortcutItem.type]
        )
        completionHandler(true)
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Forward the URL to the JS layer so the OAuth-callback handler
        // can pluck the ?code= off it. We still chain into Capacitor's
        // default proxy so other plugins (e.g. Share) can react too.
        NotificationCenter.default.post(
            name: NSNotification.Name("RavidUrlOpen"),
            object: nil,
            userInfo: ["url": url.absoluteString]
        )
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    // Capacitor 8 dropped the (continue userActivity:) overload — we
    // don't use universal links anyway, so stub it.
    func application(_ application: UIApplication,
                     continue userActivity: NSUserActivity,
                     restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return false
    }
}
