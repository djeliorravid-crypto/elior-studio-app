# Mac Catalyst settings for the App target only: enable Catalyst, keep the same bundle id,
# sandbox entitlements and manual signing for the macOS SDK. Args: TEAM_ID PROFILE_NAME
require 'xcodeproj'
require 'fileutils'
team, profile = ARGV[0], ARGV[1]
FileUtils.cp('ios-src/Catalyst.entitlements', 'ios/App/App/Catalyst.entitlements')
proj = Xcodeproj::Project.open('ios/App/App.xcodeproj')
t = proj.targets.find { |x| x.name == 'App' }
t.build_configurations.each do |c|
  s = c.build_settings
  s['SUPPORTS_MACCATALYST'] = 'YES'
  s['DERIVE_MACCATALYST_PRODUCT_BUNDLE_IDENTIFIER'] = 'NO'
  s['TARGETED_DEVICE_FAMILY'] = '1,2,6'
  s['CODE_SIGN_ENTITLEMENTS[sdk=macosx*]'] = 'App/Catalyst.entitlements'
  s['CODE_SIGN_STYLE'] = 'Manual'
  s['DEVELOPMENT_TEAM'] = team
  s['CODE_SIGN_IDENTITY[sdk=macosx*]'] = 'Apple Distribution'
  s['PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*]'] = profile
  s['PRODUCT_NAME'] = 'Elior Projects'      # Finder / Applications show "Elior Projects.app"
  s['PRODUCT_MODULE_NAME'] = 'App'          # Swift module name unchanged
end
proj.save
puts 'catalyst settings applied'

# CocoaPods build (Capacitor from source): let every pod target build for Mac Catalyst too
pods = 'ios/App/Pods/Pods.xcodeproj'
if File.exist?(pods)
  pp = Xcodeproj::Project.open(pods)
  pp.targets.each { |tg| tg.build_configurations.each { |c| c.build_settings['SUPPORTS_MACCATALYST'] = 'YES'; c.build_settings['CODE_SIGNING_ALLOWED'] = 'NO' } }
  pp.save
  puts 'pods: catalyst enabled'
end
