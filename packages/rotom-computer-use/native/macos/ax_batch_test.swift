import Foundation
import ApplicationServices

/// Deterministic checks for batched AX decoding, the capture policy and the short-TTL cache.
enum AXBatchSelfTest {
	static func run() -> Int {
		var failures = 0
		func check(_ name: String, _ ok: Bool) {
			print("case \(name) \(ok ? "pass" : "FAIL")")
			if !ok { failures += 1 }
		}

		let point = CGPoint(x: 10, y: 20)
		let size = CGSize(width: 100, height: 30)
		var pointCopy = point
		var sizeCopy = size
		var unsupported: AXError = .attributeUnsupported
		let pointValue = AXValueCreate(.cgPoint, &pointCopy)!
		let sizeValue = AXValueCreate(.cgSize, &sizeCopy)!
		let errorValue = AXValueCreate(.axError, &unsupported)!

		let valuesByName: [String: Any] = [
			AXBatchAttributeName.role: "AXButton",
			AXBatchAttributeName.subrole: "AXPushButton",
			AXBatchAttributeName.actions: ["AXPress", "AXShowMenu"],
			AXBatchAttributeName.title: "Save",
			AXBatchAttributeName.description: "Save file",
			AXBatchAttributeName.value: "value-text",
			AXBatchAttributeName.position: pointValue,
			AXBatchAttributeName.size: sizeValue,
			AXBatchAttributeName.identifier: "save-btn",
			AXBatchAttributeName.focused: NSNumber(value: true),
			AXBatchAttributeName.enabled: true,
			AXBatchAttributeName.placeholder: "placeholder",
			AXBatchAttributeName.help: "help text",
		]
		let names = AXBatchAttributeName.lookNames
		let fullValues = names.map { valuesByName[$0] as Any? }
		let full = AXBatchReader.decode(names: names, values: fullValues)
		check("batch-role", full.role == "AXButton")
		check("batch-subrole", full.subrole == "AXPushButton")
		check("batch-actions", full.actionsDecoded && full.actions == ["AXPress", "AXShowMenu"])
		check("batch-title-description", full.title == "Save" && full.description == "Save file")
		check("batch-value-string", full.value == "value-text")
		check("batch-frame", full.frame == CGRect(x: 10, y: 20, width: 100, height: 30))
		check("batch-identifier", full.identifier == "save-btn")
		check("batch-booleans", full.focused && full.enabled == true)
		check("batch-extra-text", full.placeholder == "placeholder" && full.help == "help text")

		var errorValues: [Any?] = Array(repeating: nil, count: names.count)
		if let index = names.firstIndex(of: AXBatchAttributeName.role) { errorValues[index] = errorValue }
		if let index = names.firstIndex(of: AXBatchAttributeName.actions) { errorValues[index] = errorValue }
		if let index = names.firstIndex(of: AXBatchAttributeName.value) { errorValues[index] = NSNumber(value: 42) }
		let errored = AXBatchReader.decode(names: [AXBatchAttributeName.role, AXBatchAttributeName.actions, AXBatchAttributeName.value], values: [
			errorValue, errorValue, NSNumber(value: 42),
		])
		check("batch-error-placeholder-role", errored.role.isEmpty)
		check("batch-error-placeholder-actions", !errored.actionsDecoded && errored.actions.isEmpty)
		check("batch-non-string-value", errored.value == nil)

		let missing = AXBatchReader.decode(names: names, values: [])
		check("batch-missing-values", missing.role.isEmpty && missing.frame == nil && !missing.focused && !missing.actionsDecoded)
		let nullValues: [Any?] = [NSNull(), NSNull(), NSNull()]
		let nulled = AXBatchReader.decode(names: [AXBatchAttributeName.role, AXBatchAttributeName.title, AXBatchAttributeName.actions], values: nullValues)
		check("batch-null-values", nulled.role.isEmpty && nulled.title.isEmpty && !nulled.actionsDecoded)
		check("batch-empty-actions-is-decoded", AXBatchReader.decode(names: [AXBatchAttributeName.actions], values: [[] as [String]]).actionsDecoded)

		// Semantic mode must never enter captureWindow / ScreenCaptureKit.
		check("capture-semantic-skips", !LookCapturePolicy.shouldCapture(isMenuRoot: false, includeImage: false, readText: "auto"))
		check("capture-semantic-never-skips", !LookCapturePolicy.shouldCapture(isMenuRoot: false, includeImage: false, readText: "never"))
		check("capture-read-text-always", LookCapturePolicy.shouldCapture(isMenuRoot: false, includeImage: false, readText: "always"))
		check("capture-image", LookCapturePolicy.shouldCapture(isMenuRoot: false, includeImage: true, readText: "never"))
		check("capture-menu-excluded", !LookCapturePolicy.shouldCapture(isMenuRoot: true, includeImage: true, readText: "always"))

		var clock: TimeInterval = 100
		let cache = ShortTTLCache<String, Int>(ttl: 2.5, now: { clock })
		check("cache-miss", cache.get("w1") == nil)
		cache.put("w1", value: 7)
		check("cache-hit", cache.get("w1") == 7)
		clock += 2.49
		check("cache-fresh-before-ttl", cache.get("w1") == 7)
		clock += 0.02
		check("cache-expires-at-ttl", cache.get("w1") == nil)
		cache.put("w2", value: 9)
		cache.invalidate("w2")
		check("cache-invalidates-entry", cache.get("w2") == nil)
		cache.put("w3", value: 3)
		cache.put("w4", value: 4)
		cache.removeAll()
		check("cache-clear-all", cache.get("w3") == nil && cache.get("w4") == nil)
		check("cache-stats", cache.stats().hits == 2 && cache.stats().misses == 5)

		print("ax-batch failures=\(failures)")
		return failures
	}
}
