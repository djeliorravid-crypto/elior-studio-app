#!/bin/bash
# Scene setup without a storyboard: one window, created by App.SceneDelegate with ProjectsViewController.
P=ios/App/App/Info.plist
pb() { /usr/libexec/PlistBuddy -c "$1" "$P" 2>/dev/null || true; }
K=:UIApplicationSceneManifest
pb "Delete :UIMainStoryboardFile"
pb "Delete $K"
pb "Add $K dict"
pb "Add $K:UIApplicationSupportsMultipleScenes bool false"
pb "Add $K:UISceneConfigurations dict"
pb "Add $K:UISceneConfigurations:UIWindowSceneSessionRoleApplication array"
pb "Add $K:UISceneConfigurations:UIWindowSceneSessionRoleApplication:0 dict"
pb "Add $K:UISceneConfigurations:UIWindowSceneSessionRoleApplication:0:UISceneConfigurationName string Default"
pb "Add $K:UISceneConfigurations:UIWindowSceneSessionRoleApplication:0:UISceneDelegateClassName string App.SceneDelegate"
echo "scene manifest set"
