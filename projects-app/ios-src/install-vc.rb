# Adds ProjectsViewController.swift to the App target and points Main.storyboard at it.
require 'xcodeproj'
require 'fileutils'
FileUtils.cp('ios-src/ProjectsViewController.swift', 'ios/App/App/ProjectsViewController.swift')
FileUtils.cp('ios-src/App.entitlements', 'ios/App/App/App.entitlements')
proj = Xcodeproj::Project.open('ios/App/App.xcodeproj')
target = proj.targets.find { |t| t.name == 'App' }
group = proj.main_group.find_subpath('App', false) || proj.main_group
unless group.files.any? { |f| f.path == 'ProjectsViewController.swift' }
  ref = group.new_file('ProjectsViewController.swift')
  target.add_file_references([ref])
end
target.build_configurations.each { |c| c.build_settings['CODE_SIGN_ENTITLEMENTS'] = 'App/App.entitlements' }
proj.save
sb = 'ios/App/App/Base.lproj/Main.storyboard'
t = File.read(sb)
p2 = t.sub(/customClass="CAPBridgeViewController"\s+customModule="Capacitor"/, 'customClass="ProjectsViewController" customModuleProvider="target"')
File.write(sb, p2)
puts(p2 != t ? 'storyboard repointed' : 'storyboard pattern not found')
