// Elior Projects — app delegate.
//  • Audio session .playback → songs keep playing in the background / lock screen.
//  • Push notifications (APNs): asks once, gets the device token, and hands it to the
//    view controller, which registers it with the platform from inside the signed-in page.
//  • Tapping a notification opens the URL it carries (a /studio link) in the app.
import UIKit
import AVFoundation
import UserNotifications
import Capacitor

extension Notification.Name {
    static let epPushToken = Notification.Name("EPPushToken")
    static let epOpenURL = Notification.Name("EPOpenURL")
    static let epPushError = Notification.Name("EPPushError")
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {}
        application.beginReceivingRemoteControlEvents()

        // permission is asked when the page requests it (window.webkit.messageHandlers.push → {action:'register'})
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().getNotificationSettings { st in
            if st.authorizationStatus == .authorized { DispatchQueue.main.async { application.registerForRemoteNotifications() } }
        }
        // cold launch from a notification tap
        if let info = launchOptions?[.remoteNotification] as? [AnyHashable: Any], let u = info["url"] as? String {
            UserDefaults.standard.set(u, forKey: "ep_pending_url")
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        UserDefaults.standard.set(hex, forKey: "ep_push_token")
        NotificationCenter.default.post(name: .epPushToken, object: hex)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        UserDefaults.standard.set("apns: " + error.localizedDescription, forKey: "ep_push_error")
        NotificationCenter.default.post(name: .epPushError, object: nil)
    }

    // show banners while the app is open too
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let u = response.notification.request.content.userInfo["url"] as? String {
            UserDefaults.standard.set(u, forKey: "ep_pending_url")
            NotificationCenter.default.post(name: .epOpenURL, object: u)
        }
        completionHandler()
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}
