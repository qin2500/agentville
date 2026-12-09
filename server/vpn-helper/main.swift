// Agentville VPN Helper: the one program the user grants Accessibility to, so that Agentville can press
// NordVPN's own Disconnect button (NordVPN on macOS has no CLI and no disconnect URL).
//
// Scope, by construction:
// - It acts only on the genuine NordVPN app: the running process must pass a code-signing check against
//   NordVPN's Apple-issued Team ID, and every UI element it reads or presses must belong to that process.
// - Its only action is "disconnect": open NordVPN's menu bar item or window and press a control named
//   Disconnect, then close whatever it opened. There is no general "press this" command.
// - "probe" describes NordVPN's controls for troubleshooting, with all text redacted except a few
//   connection words, so it can't read account or server details.
// - It only opens the Accessibility pane of System Settings and NordVPN itself (by its verified path).
// - It writes one JSON result to its own folder; the caller passes a request id, never a path.
//   It reads no files, keeps no state and makes no network requests. Every run exits within 30 s.
// - Signed with the hardened runtime and no entitlements (vpn.mjs), so no code can be injected into it.
//
// Launched through LaunchServices (`open -g -n -W -a <app> --args <command> <request id>`), so macOS
// attributes the Accessibility permission to this app alone, not to the caller.
//
// Commands: trusted | request | settings | disconnect | probe
// vpn.mjs rebuilds the app only when this file changes: a rebuilt app needs the permission granted again.

import AppKit
import ApplicationServices
import Foundation
import Security

let bundleId = "com.nordvpn.macos"
let requirement = "anchor apple generic and identifier \"com.nordvpn.macos\" and certificate leaf[subject.OU] = \"W5W395V82Y\""
let outDir = FileManager.default.homeDirectoryForCurrentUser
  .appendingPathComponent("Library/Application Support/Agentville VPN Helper/out", isDirectory: true)
let args = CommandLine.arguments
let command = args.count > 1 ? args[1] : ""
let requestId = args.count > 2 ? args[2] : ""

func finish(_ obj: [String: Any]) -> Never {
  var out = obj
  out["id"] = requestId
  if requestId.range(of: "\\A[a-z0-9-]{1,40}\\z", options: .regularExpression) != nil,
    let data = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
  {
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    let file = outDir.appendingPathComponent("\(requestId).json")
    let tmp = outDir.appendingPathComponent(".\(requestId).tmp")
    if (try? data.write(to: tmp)) != nil { _ = try? FileManager.default.replaceItemAt(file, withItemAt: tmp) }
  }
  exit(0)
}

// Watchdog: never left running.
DispatchQueue.global().asyncAfter(deadline: .now() + 30) { finish(["ok": false, "error": "timed out"]) }

// MARK: - The genuine NordVPN

func genuine(_ pid: pid_t) -> Bool {
  var code: SecCode?
  let attrs = [kSecGuestAttributePid: NSNumber(value: pid)] as CFDictionary
  guard SecCodeCopyGuestWithAttributes(nil, attrs, [], &code) == errSecSuccess, let code = code else { return false }
  var req: SecRequirement?
  guard SecRequirementCreateWithString(requirement as CFString, [], &req) == errSecSuccess, let req = req else { return false }
  return SecCodeCheckValidity(code, [], req) == errSecSuccess
}

func genuineBundle(_ url: URL) -> Bool {
  var code: SecStaticCode?
  var req: SecRequirement?
  guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code = code,
    SecRequirementCreateWithString(requirement as CFString, [], &req) == errSecSuccess, let req = req
  else { return false }
  return SecStaticCodeCheckValidity(code, [], req) == errSecSuccess
}

/// The running, verified NordVPN: its pid and app element. Any impostor with the same bundle id is skipped.
func nord() -> (pid: pid_t, app: AXUIElement, url: URL?)? {
  for a in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) where genuine(a.processIdentifier) {
    return (a.processIdentifier, AXUIElementCreateApplication(a.processIdentifier), a.bundleURL)
  }
  return nil
}

// MARK: - AX, confined to one pid

var targetPid: pid_t = 0

func own(_ el: AXUIElement) -> Bool {
  var pid: pid_t = 0
  return AXUIElementGetPid(el, &pid) == .success && pid == targetPid
}
func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func str(_ el: AXUIElement, _ name: String) -> String { (attr(el, name) as? String) ?? "" }
func elements(_ el: AXUIElement, _ name: String) -> [AXUIElement] {
  guard let raw = attr(el, name) else { return [] }
  let list: [AnyObject] = (raw as? [AnyObject]) ?? [raw]
  return list.compactMap { v in
    guard CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    let e = v as! AXUIElement
    return own(e) ? e : nil
  }
}
func kids(_ el: AXUIElement) -> [AXUIElement] { elements(el, kAXChildrenAttribute) }
func labels(_ el: AXUIElement) -> [String] {
  [str(el, kAXTitleAttribute), str(el, kAXDescriptionAttribute), str(el, "AXIdentifier")].filter { !$0.isEmpty }
}
func press(_ el: AXUIElement) -> Bool { own(el) && AXUIElementPerformAction(el, kAXPressAction as CFString) == .success }

func extras(_ app: AXUIElement) -> [AXUIElement] { elements(app, "AXExtrasMenuBar") }
func windows(_ app: AXUIElement) -> [AXUIElement] { elements(app, kAXWindowsAttribute) }
func roots(_ app: AXUIElement) -> [AXUIElement] {
  var all = windows(app) + extras(app)
  for k in kids(app) where str(k, kAXRoleAttribute) != kAXMenuBarRole && !all.contains(where: { CFEqual($0, k) }) { all.append(k) }
  return all
}

func walk(_ roots: [AXUIElement], maxDepth: Int = 18, _ visit: (AXUIElement, Int) -> Bool) {
  var stack = roots.map { ($0, 0) }
  var n = 0
  while let (el, d) = stack.popLast(), n < 5000 {
    n += 1
    if visit(el, d) { return }
    if d < maxDepth { for k in kids(el).reversed() { stack.append((k, d + 1)) } }
  }
}

/// A control whose own name is Disconnect (not "Disconnect on Wi-Fi" and the like).
func isDisconnect(_ el: AXUIElement) -> Bool {
  let role = str(el, kAXRoleAttribute)
  guard ["AXButton", "AXMenuItem", "AXMenuButton", "AXLink", "AXStaticText"].contains(role) else { return false }
  return labels(el).contains { l in
    let t = l.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return t == "disconnect" || t == "disconnectbutton" || t == "connectioncarddisconnectbutton" || t.hasSuffix(".disconnectbutton")
  }
}
/// The pressable element for a Disconnect label: itself, or the nearest ancestor that can be pressed.
func pressable(_ el: AXUIElement) -> AXUIElement {
  var cur: AXUIElement? = el
  for _ in 0..<3 {
    guard let c = cur else { break }
    var names: CFArray?
    if AXUIElementCopyActionNames(c, &names) == .success, ((names as? [String]) ?? []).contains(kAXPressAction) { return c }
    cur = elements(c, kAXParentAttribute).first
  }
  return el
}

func findDisconnect(_ app: AXUIElement, in rs: [AXUIElement], waitMs: Int) -> AXUIElement? {
  let end = Date().addingTimeInterval(Double(waitMs) / 1000)
  repeat {
    var hit: AXUIElement?
    walk(rs.isEmpty ? roots(app) : rs) { el, _ in
      if isDisconnect(el) { hit = el; return true }
      return false
    }
    if let h = hit { return pressable(h) }
    Thread.sleep(forTimeInterval: 0.15)
  } while Date() < end
  return nil
}

/// A control whose own label is exactly one of `names` (NordVPN's English strings, compared case-insensitively).
func labelled(_ el: AXUIElement, _ names: Set<String>) -> Bool {
  let role = str(el, kAXRoleAttribute)
  guard ["AXButton", "AXMenuItem", "AXMenuButton", "AXLink", "AXPopUpButton", "AXStaticText", "AXCheckBox"].contains(role) else { return false }
  return labels(el).contains { names.contains($0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }
}

/// Inside an open menu only (never the window): the item labelled one of `names`. "Turn off" is only ever
/// pressed here, in the menu that the connection's own Pause control opened, never as a free-floating button.
func findInMenus(_ app: AXUIElement, _ names: Set<String>, waitMs: Int) -> AXUIElement? {
  let end = Date().addingTimeInterval(Double(waitMs) / 1000)
  repeat {
    var menus: [AXUIElement] = []
    walk(roots(app), maxDepth: 10) { el, _ in
      if str(el, kAXRoleAttribute) == kAXMenuRole { menus.append(el) }
      return false
    }
    var hit: AXUIElement?
    walk(menus) { el, _ in
      if labelled(el, names) { hit = el; return true }
      return false
    }
    if let h = hit { return pressable(h) }
    Thread.sleep(forTimeInterval: 0.15)
  } while Date() < end
  return nil
}

/// Open a control's menu without pressing it (AXShowMenu): a plain press on Pause would pause for the default time.
func showMenu(_ el: AXUIElement) -> Bool {
  var names: CFArray?
  guard own(el), AXUIElementCopyActionNames(el, &names) == .success, ((names as? [String]) ?? []).contains("AXShowMenu") else { return false }
  return AXUIElementPerformAction(el, "AXShowMenu" as CFString) == .success
}
func findLabelled(_ app: AXUIElement, _ names: Set<String>) -> [AXUIElement] {
  var out: [AXUIElement] = []
  walk(roots(app)) { el, _ in
    if labelled(el, names) { out.append(el) }
    return false
  }
  return out
}

let OFF_ITEMS: Set<String> = ["turn off", "disconnect"]
let PAUSE_CONTROLS: Set<String> = ["pause", "pause connection"]

func cancelMenus(_ app: AXUIElement) {
  walk(roots(app), maxDepth: 8) { el, _ in
    if str(el, kAXRoleAttribute) == kAXMenuRole { AXUIElementPerformAction(el, kAXCancelAction as CFString) }
    return false
  }
}

let settingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!

switch command {
case "trusted":
  finish(["ok": true, "trusted": AXIsProcessTrusted()])

case "request":
  // Adds this app to the Accessibility list (switched off) and shows macOS's own prompt, then opens the pane,
  // so the only thing left for the user is the switch next to "Agentville VPN Helper".
  let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  let trusted = AXIsProcessTrustedWithOptions(opts)
  if !trusted { Thread.sleep(forTimeInterval: 0.8); NSWorkspace.shared.open(settingsURL) }
  finish(["ok": true, "trusted": trusted])

case "settings":
  NSWorkspace.shared.open(settingsURL)
  finish(["ok": true, "trusted": AXIsProcessTrusted()])

case "disconnect":
  guard AXIsProcessTrusted() else { finish(["ok": false, "error": "no permission", "trusted": false]) }
  guard let n = nord() else { finish(["ok": false, "error": "NordVPN isn't running", "trusted": true]) }
  targetPid = n.pid
  let startWindows = windows(n.app)
  var via = ""
  var pressed = false
  // 1. A Disconnect control already on screen.
  if let el = findDisconnect(n.app, in: [], waitMs: 0) { pressed = press(el); via = "visible" }
  // 2. Its menu bar item: a Disconnect or Turn off item in the menu it opens.
  if !pressed, let item = extras(n.app).flatMap({ kids($0) }).first ?? extras(n.app).first {
    if press(item) {
      if let el = findInMenus(n.app, OFF_ITEMS, waitMs: 2500) ?? findDisconnect(n.app, in: [], waitMs: 500) { pressed = press(el); via = "menu bar" }
    }
    cancelMenus(n.app)
  }
  // 2b. The connection card's Pause control: open its menu (never press Pause) and choose Turn off.
  func viaPauseMenu() {
    for c in findLabelled(n.app, PAUSE_CONTROLS) {
      // The control itself, or a menu-arrow sibling right next to it.
      var candidates = [c]
      if let parent = elements(c, kAXParentAttribute).first { candidates += kids(parent).filter { !CFEqual($0, c) && ["AXMenuButton", "AXPopUpButton", "AXButton"].contains(str($0, kAXRoleAttribute)) } }
      for m in candidates where showMenu(m) {
        if let el = findInMenus(n.app, OFF_ITEMS, waitMs: 2000) { pressed = press(el); via = "pause menu"; return }
        cancelMenus(n.app)
      }
    }
  }
  if !pressed { viaPauseMenu() }
  // 3. Its window, shown without taking focus.
  if !pressed, let url = n.url, genuineBundle(url) {
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = false
    let done = DispatchSemaphore(value: 0)
    NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, _ in done.signal() }
    _ = done.wait(timeout: .now() + 5)
    if let el = findDisconnect(n.app, in: [], waitMs: 5000) { pressed = press(el); via = "window" }
    else { Thread.sleep(forTimeInterval: 0.5); viaPauseMenu() }
  }
  // A confirmation, if NordVPN asks for one.
  if pressed, let el = findDisconnect(n.app, in: [], waitMs: 700) { _ = press(el) }
  // Always put back what was opened.
  cancelMenus(n.app)
  for w in windows(n.app) where !startWindows.contains(where: { CFEqual($0, w) }) {
    if let close = elements(w, kAXCloseButtonAttribute).first { _ = press(close) }
  }
  finish(pressed ? ["ok": true, "trusted": true, "via": via] : ["ok": false, "trusted": true, "error": "couldn't find NordVPN's Disconnect button"])

case "probe":
  // Troubleshooting: NordVPN's control tree with text redacted, except connection words.
  guard AXIsProcessTrusted() else { finish(["ok": false, "error": "no permission", "trusted": false]) }
  guard let n = nord() else { finish(["ok": false, "error": "NordVPN isn't running", "trusted": true]) }
  targetPid = n.pid
  let keep = try! NSRegularExpression(pattern: "^(quick ?connect|connect|connected|disconnect|pause|pause connection|turn off|resume|cancel|close|more|options|nordvpn|paused|[a-z]*(connect|disconnect|pause)[a-z]*button)$", options: [.caseInsensitive])
  func redact(_ s: String) -> String {
    let t = s.trimmingCharacters(in: .whitespaces)
    return keep.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) != nil ? t : "#\(t.count)"
  }
  var budget = 1500
  func describe(_ el: AXUIElement, _ depth: Int) -> [String: Any] {
    budget -= 1
    var d: [String: Any] = ["role": str(el, kAXRoleAttribute)]
    let sub = str(el, kAXSubroleAttribute)
    if !sub.isEmpty { d["subrole"] = sub }
    let l = labels(el).map(redact)
    if !l.isEmpty { d["labels"] = l }
    var acts: CFArray?
    if AXUIElementCopyActionNames(el, &acts) == .success, ((acts as? [String]) ?? []).contains("AXShowMenu") { d["menu"] = true }
    if depth < 18 && budget > 0 {
      let ks = kids(el).compactMap { k -> [String: Any]? in budget > 0 ? describe(k, depth + 1) : nil }
      if !ks.isEmpty { d["kids"] = ks }
    }
    return d
  }
  finish(["ok": true, "trusted": true, "extras": extras(n.app).map { describe($0, 0) }, "windows": windows(n.app).map { describe($0, 0) }])

default:
  finish(["ok": false, "error": "unknown command"])
}
