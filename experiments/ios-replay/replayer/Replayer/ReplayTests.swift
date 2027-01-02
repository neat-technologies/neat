import XCTest

// Experiment for neat#2338: replays recorded UI flows (UiFlowRecordingSchema) on an iOS app with no
// model. It mirrors `replayFlow` in packages/core/ui-driver/driver.mjs: elements are found by exact
// role and label, and an element that isn't there or can't be acted on in time is `step-missing`.
//
// It drives any installed app by bundle id, so the app under test needs no change and no test target.
// The plan comes in as a JSON file and the answer goes out as one, in UiDriverReplayOutputSchema's shape.

private struct Element: Decodable { let role: String; let label: String }
private struct Step: Decodable { let op: String; let role: String?; let label: String?; let input: String? }
private struct Anchors: Decodable { let present: [Element]; let absent: [Element] }
private struct Flow: Decodable { let name: String; let inputs: [String: String]; let steps: [Step]; let anchors: Anchors }
private struct Plan: Decodable { let bundleId: String; let stepTimeoutMs: Int; let flows: [Flow] }

private struct Failure: Error { let reason: String }

// Roles are XCUITest element types by name. An unknown one is the driver's gap, never a missing step.
private let roles: [String: XCUIElement.ElementType] = [
  "button": .button, "cell": .cell, "staticText": .staticText, "textField": .textField,
  "secureTextField": .secureTextField, "searchField": .searchField, "textView": .textView,
  "switch": .switch, "link": .link, "image": .image, "navigationBar": .navigationBar,
  "tab": .tab, "menuItem": .menuItem, "alert": .alert, "other": .other,
]

final class ReplayTests: XCTestCase {
  private let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
  private var issues: [String] = []
  private var noise: [String] = []

  // XCTest reports a refused tap or keystroke as an issue, not a thrown error. Keep them, so an action
  // that didn't land can't be read as a step that worked.
  // A crash in some other process (an app's widget extension, say) is reported here too, whenever it
  // happens. It isn't the step's doing, so it's kept apart and shown, never judged.
  override func record(_ issue: XCTIssue) {
    let text = issue.compactDescription
    if text.hasPrefix("Critical process") { noise.append(text) } else { issues.append(text) }
  }

  @MainActor func testReplay() throws {
    continueAfterFailure = true
    let env = ProcessInfo.processInfo.environment
    guard let planPath = env["NEAT_PLAN"], let outPath = env["NEAT_OUT"] else { return }
    let plan = try JSONDecoder().decode(Plan.self, from: Data(contentsOf: URL(fileURLWithPath: planPath)))
    var replays: [[String: Any]] = []
    var debug: [[String: Any]] = []
    for flow in plan.flows {
      issues = []
      noise = []
      let app = XCUIApplication(bundleIdentifier: plan.bundleId)
      let started = Date()
      var stepMs: [Int] = []
      var result: [String: Any]
      do {
        result = try replay(flow, app, TimeInterval(plan.stepTimeoutMs) / 1000, &stepMs)
      } catch let failure as Failure {
        result = ["status": "not-run", "reason": failure.reason]
      }
      if result["status"] as? String == "passed", !issues.isEmpty {
        result = ["status": "not-run", "reason": "driver: unattributed XCTest issue"]
      }
      var entry: [String: Any] = [
        "name": flow.name, "ms": Int(Date().timeIntervalSince(started) * 1000), "stepMs": stepMs, "issues": issues, "noise": noise,
      ]
      if env["NEAT_TREE"] == "1" { entry["tree"] = app.debugDescription }
      replays.append(["name": flow.name, "result": result])
      debug.append(entry)
      app.terminate()
    }
    let out = try JSONSerialization.data(withJSONObject: ["replays": replays, "debug": debug])
    try out.write(to: URL(fileURLWithPath: outPath))
  }

  @MainActor private func query(_ root: XCUIApplication, _ role: String, _ label: String) throws -> XCUIElementQuery {
    guard let type = roles[role] else { throw Failure(reason: "driver: unknown role \(role)") }
    // A field with no label is named by its placeholder, as the accessible name Playwright's getByRole matches
    // falls back to it on the web. SwiftUI's `TextField("Name", text:)` has only that.
    return root.descendants(matching: type).matching(
      NSPredicate(format: "label == %@ OR (label == '' AND placeholderValue == %@)", label, label))
  }

  /// The first element with exactly this role and label, in the app or in a system alert over it.
  @MainActor private func find(_ app: XCUIApplication, _ role: String, _ label: String, _ timeout: TimeInterval, act: Bool) throws -> XCUIElement? {
    let candidates = [try query(app, role, label).firstMatch, try query(system, role, label).firstMatch]
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
      // A system alert covers the app, so while one is up nothing in the app can be acted on.
      let alert = system.alerts.firstMatch.exists
      let element = alert ? candidates[1] : candidates[0]
      if element.exists, !act || (element.isEnabled && element.isHittable) { return element }
      RunLoop.current.run(until: Date().addingTimeInterval(0.2))
    } while Date() < deadline
    return nil
  }

  @MainActor private func replay(_ flow: Flow, _ app: XCUIApplication, _ timeout: TimeInterval, _ stepMs: inout [Int]) throws -> [String: Any] {
    app.launch()
    guard app.wait(for: .runningForeground, timeout: 30), issues.isEmpty else { return ["status": "not-run", "reason": "repo-timeout"] }
    for (i, step) in flow.steps.enumerated() {
      let began = Date()
      let missing: [String: Any] = ["status": "step-missing", "step": i + 1]
      let input = step.input.flatMap { flow.inputs[$0] } ?? ""
      switch step.op {
      case "press", "fill":
        guard let element = try find(app, step.role ?? "", step.label ?? "", timeout, act: true) else { return missing }
        element.tap()
        if step.op == "fill" { element.typeText(input) }
      case "type":
        // The focused field, not a visible keyboard: with a hardware keyboard present iOS shows none.
        let focused = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
        guard focused.waitForExistence(timeout: timeout) else { return missing }
        app.typeText(input)
      case "back":
        // The navigation bar's own back button, whatever its label says.
        let back = app.buttons.matching(identifier: "BackButton").firstMatch
        guard back.waitForExistence(timeout: timeout), back.isHittable else { return missing }
        back.tap()
      case "enter": app.typeText("\n")
      case "scroll-down": app.swipeUp()
      case "scroll-up": app.swipeDown()
      case "wait": RunLoop.current.run(until: Date().addingTimeInterval(0.5))
      default: throw Failure(reason: "driver: \(step.op) isn't built")
      }
      stepMs.append(Int(Date().timeIntervalSince(began) * 1000))
      if !issues.isEmpty { return missing }
    }
    var failed: [[String: Any]] = []
    for (i, a) in flow.anchors.present.enumerated() where try find(app, a.role, a.label, timeout, act: false) == nil {
      failed.append(["index": i, "kind": "present"])
    }
    for (i, a) in flow.anchors.absent.enumerated() where try query(app, a.role, a.label).firstMatch.exists {
      failed.append(["index": i, "kind": "absent"])
    }
    return failed.isEmpty ? ["status": "passed"] : ["status": "anchor-failed", "anchors": failed]
  }
}
