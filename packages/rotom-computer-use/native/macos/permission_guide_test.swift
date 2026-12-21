import Foundation

/// Offline native checks: parsing, placement and copy. Never opens a window.
enum PermissionGuideSelfTest {
	static func run() -> Int {
		var failures = 0
		func check(_ name: String, _ ok: Bool) { print("case \(name) \(ok ? "pass" : "FAIL")"); if !ok { failures += 1 } }
		func rejects(_ request: [String: Any]) -> Bool {
			do { _ = try PermissionGuideRequest.parse(request); return false } catch { return true }
		}
		let accessibility: [String: Any] = ["kind": "accessibility", "state": "granted"]
		let recording: [String: Any] = ["kind": "screenRecording", "state": "current"]
		let steps = [
			PermissionGuideStep(kind: "accessibility", state: .granted),
			PermissionGuideStep(kind: "screenRecording", state: .current),
		]
		let expectedShow = PermissionGuideRequest.show(guideId: "g", steps: steps)
		let expectedHide = PermissionGuideRequest.hide(guideId: "g")
		func parses(_ request: [String: Any], as expected: PermissionGuideRequest) -> Bool {
			guard let parsed = try? PermissionGuideRequest.parse(request) else { return false }
			return parsed == expected
		}
		check("parse-show", parses(["action": "show", "guideId": "g", "steps": [accessibility, recording]], as: expectedShow))
		check("parse-hide", parses(["action": "hide", "guideId": "g"], as: expectedHide))
		check("reject-missing-guide-id", rejects(["action": "show", "steps": [accessibility]]))
		check("reject-long-guide-id", rejects(["action": "hide", "guideId": String(repeating: "g", count: 65)]))
		check("reject-unknown-action", rejects(["action": "toggle", "guideId": "g"]))
		check("reject-empty-steps", rejects(["action": "show", "guideId": "g", "steps": [[String: Any]]()]))
		check("reject-unknown-kind", rejects(["action": "show", "guideId": "g", "steps": [["kind": "camera", "state": "current"]]]))
		check("reject-duplicate-kind", rejects(["action": "show", "guideId": "g", "steps": [accessibility, accessibility]]))
		check("reject-unknown-state", rejects(["action": "show", "guideId": "g", "steps": [["kind": "accessibility", "state": "done"]]]))
		check("reject-two-current", rejects(["action": "show", "guideId": "g", "steps": [
			["kind": "accessibility", "state": "current"], recording,
		]]))
		// Free text never reaches the panel: unknown keys are ignored, not rendered.
		check("ignore-client-text", parses(["action": "hide", "guideId": "g", "title": "x"], as: expectedHide))

		let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
		let size = CGSize(width: 300, height: 200)
		let gap = PermissionGuidePlacement.gap
		check("place-right", PermissionGuidePlacement.origin(panel: size, anchor: CGRect(x: 100, y: 200, width: 800, height: 600), screen: screen) == CGPoint(x: 900 + gap, y: 600))
		check("place-left", PermissionGuidePlacement.origin(panel: size, anchor: CGRect(x: 600, y: 200, width: 800, height: 600), screen: screen) == CGPoint(x: 600 - gap - 300, y: 600))
		check("place-overlap", PermissionGuidePlacement.origin(panel: size, anchor: CGRect(x: 100, y: 200, width: 1300, height: 600), screen: screen) == CGPoint(x: 1440 - 300 - gap, y: 600))
		check("place-without-anchor", PermissionGuidePlacement.origin(panel: size, anchor: nil, screen: screen) == CGPoint(x: 1440 - 300 - gap, y: 900 - 200 - gap))
		check("place-clamped-top", PermissionGuidePlacement.origin(panel: size, anchor: CGRect(x: 100, y: 700, width: 800, height: 600), screen: screen).y == 700)
		check("place-clamped-bottom", PermissionGuidePlacement.origin(panel: size, anchor: CGRect(x: 100, y: -500, width: 800, height: 600), screen: screen).y == 0)
		check("cg-to-appkit", PermissionGuidePlacement.appKitRect(fromCG: CGRect(x: 10, y: 20, width: 100, height: 50), primaryHeight: 900) == CGRect(x: 10, y: 830, width: 100, height: 50))

		check("copy-language", PermissionGuideCopy.isChinese(["zh-Hans-CN", "en"]) && !PermissionGuideCopy.isChinese(["en-US", "zh-Hans"]) && !PermissionGuideCopy.isChinese([]))
		check("list-entry-name", PermissionGuideContent.listEntryName(bundleName: "pi-computer-use", displayName: "Rotom Computer Use") == "pi-computer-use")
		check("list-entry-name-fallback", PermissionGuideContent.listEntryName(bundleName: nil, displayName: "Rotom Computer Use") == "Rotom Computer Use")
		let rows = PermissionGuideContent.rows(for: steps, chinese: false)
		check("rows-numbered", rows == [
			PermissionGuideRow(id: 1, title: "Accessibility", state: .granted),
			PermissionGuideRow(id: 2, title: "Screen Recording", state: .current),
		])
		print("permission-guide failures=\(failures)")
		return failures
	}
}
