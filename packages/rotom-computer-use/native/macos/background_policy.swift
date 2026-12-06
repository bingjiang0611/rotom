import Foundation

/// Background-mode decisions the helper has to make before it can know whether the
/// app accepted the input. They are pure so the native self-test can prove them
/// without a desktop, a key window or a menu bar.
enum BackgroundPolicy {
	/// A key equivalent the target app's own menu bar declares.
	///
	/// Only Command (plus optional Shift) chords are modelled: those are what the
	/// menu bar describes unambiguously. Control/Option chords and named keys
	/// (`Enter`, arrows) stay on the key-event path instead of being guessed into a
	/// menu item.
	struct MenuShortcut: Equatable {
		let character: String
		let shift: Bool
	}

	private static let commandTokens: Set<String> = ["cmd", "command", "meta", "⌘"]
	private static let shiftTokens: Set<String> = ["shift", "⇧"]

	/// Parse `["cmd", "s"]` into the Save-style shortcut a menu item can carry.
	static func menuShortcut(keys: [String]) -> MenuShortcut? {
		var command = false
		var shift = false
		var characters: [String] = []
		for raw in keys {
			let token = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
			if commandTokens.contains(token) {
				command = true
			} else if shiftTokens.contains(token) {
				shift = true
			} else if token.count == 1 {
				characters.append(token)
			} else {
				return nil
			}
		}
		guard command, characters.count == 1 else { return nil }
		return MenuShortcut(character: characters[0], shift: shift)
	}

	/// Whether a menu command provably acts on the window a request targeted.
	///
	/// Menu commands belong to the application: with several windows open, Save writes
	/// the window the app treats as key/main. Only a single-window app, or the main
	/// window itself, is safe to drive this way.
	static func menuPressAllowed(windowCount: Int, targetIsMain: Bool) -> Bool {
		if targetIsMain { return true }
		return windowCount <= 1
	}

	/// Whether the field now holds exactly `before` with `inserted` at the caret.
	///
	/// The AX write is accepted before anyone can read the field back, so this is the
	/// check that separates "the text landed" from "something was written, unknown
	/// what". A non-empty selection means the write replaced it; otherwise the
	/// inserted text must appear exactly once-cut from the previous value.
	static func insertionLanded(before: String, after: String, selected: String, inserted: String) -> Bool {
		guard !inserted.isEmpty, after != before else { return false }
		if !selected.isEmpty, before.contains(selected) {
			return replacingFirst(before, selected, with: inserted) == after
		}
		guard let range = after.range(of: inserted) else { return false }
		var remainder = after
		remainder.removeSubrange(range)
		return remainder == before
	}

	private static func replacingFirst(_ value: String, _ needle: String, with replacement: String) -> String {
		guard let range = value.range(of: needle) else { return value }
		return value.replacingCharacters(in: range, with: replacement)
	}
}

/// Session scoped availability of ScreenCaptureKit's shareable-content fetch.
///
/// `SCShareableContent.excludingDesktopWindows` does not answer at all when the helper
/// has no screen-recording attribution for its own process. Producing an image is still
/// possible through `screencapture -l`, but the old code waited out an 8 s timeout on
/// every observation before trying it (measured 10.3 s per observation in experiment 1).
/// One probe per helper session settles the question: a timeout, or two answers that do
/// not list the requested window, switch later captures straight to the fallback.
final class ScreenCaptureProbe {
	static let shared = ScreenCaptureProbe()
	/// A cold probe is allowed to take longer than a known-good call.
	static let firstProbeTimeout = DispatchTimeInterval.milliseconds(1_500)
	static let provenTimeout = DispatchTimeInterval.milliseconds(1_200)
	static let missLimit = 2

	private let lock = NSLock()
	private var disabledReason: String?
	private var answers = 0
	private var misses = 0

	/// `nil` means "do not call SCShareableContent again in this session".
	func timeoutForNextCall() -> DispatchTimeInterval? {
		lock.lock()
		defer { lock.unlock() }
		guard disabledReason == nil else { return nil }
		return answers == 0 ? ScreenCaptureProbe.firstProbeTimeout : ScreenCaptureProbe.provenTimeout
	}

	func recordTimeout() {
		lock.lock()
		defer { lock.unlock() }
		disabledReason = "timeout"
	}

	func recordAnswer(listed: Bool) {
		lock.lock()
		defer { lock.unlock() }
		answers += 1
		guard disabledReason == nil else { return }
		if listed {
			misses = 0
			return
		}
		misses += 1
		if misses >= ScreenCaptureProbe.missLimit { disabledReason = "window_not_listed" }
	}

	var status: String {
		lock.lock()
		defer { lock.unlock() }
		if let disabledReason { return "disabled:\(disabledReason)" }
		return answers == 0 ? "unprobed" : "healthy"
	}
}

/// Deterministic checks for the background policy and the capture circuit.
enum BackgroundPolicySelfTest {
	static func run() -> Int {
		var failures = 0
		func check(_ name: String, _ ok: Bool) {
			print("case \(name) \(ok ? "pass" : "FAIL")")
			if !ok { failures += 1 }
		}

		let save = BackgroundPolicy.MenuShortcut(character: "s", shift: false)
		check("menu-cmd-s", BackgroundPolicy.menuShortcut(keys: ["cmd", "s"]) == save)
		check("menu-command-word", BackgroundPolicy.menuShortcut(keys: ["Command", "S"]) == save)
		check("menu-shift-chord", BackgroundPolicy.menuShortcut(keys: ["cmd", "shift", "s"]) == BackgroundPolicy.MenuShortcut(character: "s", shift: true))
		check("menu-requires-command", BackgroundPolicy.menuShortcut(keys: ["s"]) == nil)
		check("menu-rejects-control", BackgroundPolicy.menuShortcut(keys: ["cmd", "ctrl", "s"]) == nil)
		check("menu-rejects-named-key", BackgroundPolicy.menuShortcut(keys: ["cmd", "Enter"]) == nil)
		check("menu-rejects-two-characters", BackgroundPolicy.menuShortcut(keys: ["cmd", "s", "a"]) == nil)
		check("menu-rejects-empty", BackgroundPolicy.menuShortcut(keys: []) == nil)

		check("insert-at-start", BackgroundPolicy.insertionLanded(before: "body", after: "MARK body", selected: "", inserted: "MARK "))
		check("insert-in-middle", BackgroundPolicy.insertionLanded(before: "ab", after: "axb", selected: "", inserted: "x"))
		check("insert-into-empty", BackgroundPolicy.insertionLanded(before: "", after: "x", selected: "", inserted: "x"))
		check("reject-no-change", !BackgroundPolicy.insertionLanded(before: "ab", after: "ab", selected: "", inserted: "x"))
		check("reject-rewritten", !BackgroundPolicy.insertionLanded(before: "ab", after: "xyb", selected: "", inserted: "x"))
		check("reject-empty-insert", !BackgroundPolicy.insertionLanded(before: "ab", after: "ab", selected: "", inserted: ""))
		check("replace-selection", BackgroundPolicy.insertionLanded(before: "abcd", after: "aXcd", selected: "b", inserted: "X"))
		check("reject-other-selection", !BackgroundPolicy.insertionLanded(before: "abcd", after: "aXcde", selected: "b", inserted: "X"))

		// A fresh probe answers first; a timeout disables the path for the session.
		let hung = ScreenCaptureProbe()
		check("probe-cold-budget", hung.timeoutForNextCall() == ScreenCaptureProbe.firstProbeTimeout)
		hung.recordTimeout()
		check("probe-timeout-disables", hung.timeoutForNextCall() == nil && hung.status == "disabled:timeout")
		let healthy = ScreenCaptureProbe()
		healthy.recordAnswer(listed: true)
		check("probe-healthy-budget", healthy.timeoutForNextCall() == ScreenCaptureProbe.provenTimeout && healthy.status == "healthy")
		healthy.recordAnswer(listed: false)
		check("probe-single-miss-keeps-path", healthy.timeoutForNextCall() != nil)
		healthy.recordAnswer(listed: false)
		check("probe-two-misses-disable", healthy.timeoutForNextCall() == nil && healthy.status == "disabled:window_not_listed")
		let recovering = ScreenCaptureProbe()
		recovering.recordAnswer(listed: false)
		recovering.recordAnswer(listed: true)
		recovering.recordAnswer(listed: false)
		check("probe-miss-resets-on-list", recovering.timeoutForNextCall() != nil)

		check("menu-single-window", BackgroundPolicy.menuPressAllowed(windowCount: 1, targetIsMain: false))
		check("menu-main-window-among-many", BackgroundPolicy.menuPressAllowed(windowCount: 3, targetIsMain: true))
		check("menu-sibling-window-refused", !BackgroundPolicy.menuPressAllowed(windowCount: 2, targetIsMain: false))

		print("background-policy failures=\(failures)")
		return failures
	}
}