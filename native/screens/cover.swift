// Council probe (native/mac-council-opus only): an opaque window over the
// whole screen for <seconds>, standing in for TOM in front of the app,
// without asking to control another app.
import AppKit

let seconds = Double(CommandLine.arguments.dropFirst().first ?? "30") ?? 30
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSScreen.main!.frame, styleMask: [.borderless], backing: .buffered, defer: false)
window.backgroundColor = .systemTeal
window.isOpaque = true
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { app.terminate(nil) }
app.run()
