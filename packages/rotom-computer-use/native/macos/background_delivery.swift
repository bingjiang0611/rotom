import Foundation
import AppKit

/// Pure two-tier delivery decision.
///
/// Tier 1 is background AX / targeted delivery with zero focus steal. Only the
/// `default` policy may escalate to a transient foreground HID dispatch; `ax_only`,
/// `background` and `background_text` never move focus or post HID events.
struct TwoTierDecision: Equatable {
	let escalateToForeground: Bool
	let reason: String
}

enum BackgroundDeliveryPolicy {
	/// Apps whose windows are commonly non-AX or use a Chromium/Electron/JBR renderer.
	static let chromiumElectronBundleIds: Set<String> = [
		"com.google.chrome",
		"com.google.chrome.canary",
		"com.google.chrome.beta",
		"com.github.electron",
		"com.brave.browser",
		"com.microsoft.edgemac",
		"com.microsoft.edgemac.beta",
		"com.microsoft.vscode",
		"com.microsoft.vscodeinsiders",
		"com.tinyspeck.slackmacgap",
		"com.discord.electron",
		"com.microsoft.teams2",
		"org.chromium.chromium",
		"com.vivaldi.vivaldi",
	]

	static func isKnownNonAXBundle(_ bundleId: String?) -> Bool {
		guard let bundleId else { return false }
		let lowered = bundleId.lowercased()
		if chromiumElectronBundleIds.contains(lowered) { return true }
		return lowered.hasPrefix("com.jetbrains.") || lowered.contains("electron") || lowered.contains("chromium")
	}

	static func isNonAXTarget(bundleId: String?, hasWebAreaAncestor: Bool, role: String) -> Bool {
		if hasWebAreaAncestor || role == "AXWebArea" { return true }
		return isKnownNonAXBundle(bundleId)
	}

	/// Decide whether the background tier's result should be escalated.
	///
	/// `unknown` outcomes are never replayed: an unverified write may already have
	/// reached the app, so the caller must read back instead of sending it twice.
	static func decideTwoTierDelivery(
		policy: String,
		backgroundOutcome: String?,
		errorCode: String?,
		targetIsNonAX: Bool
	) -> TwoTierDecision {
		guard policy == "default" else {
			return TwoTierDecision(escalateToForeground: false, reason: "policy_\(policy)")
		}
		if let errorCode {
			// Only a provable pre-dispatch rejection may escalate. `didnt` and
			// `unknown` may already have applied a partial write, so they are never
			// replayed (single-write contract).
			if errorCode == "foreground_required" || errorCode == "background_dropped" || errorCode == "l2_unavailable" {
				return TwoTierDecision(escalateToForeground: true, reason: errorCode)
			}
			return TwoTierDecision(escalateToForeground: false, reason: "error_\(errorCode)")
		}
		guard targetIsNonAX else {
			return TwoTierDecision(escalateToForeground: false, reason: "not_non_ax_target")
		}
		switch backgroundOutcome {
		case "didnt":
			return TwoTierDecision(escalateToForeground: false, reason: "didnt_not_replayed")
		case "unknown":
			return TwoTierDecision(escalateToForeground: false, reason: "unknown_not_replayed")
		case "worked":
			return TwoTierDecision(escalateToForeground: false, reason: "worked")
		default:
			return TwoTierDecision(escalateToForeground: false, reason: "outcome_missing")
		}
	}

	/// Tier-one transport for `act`. `ax_only` must never choose HID unless the caller
	/// explicitly pinned it, in which case `rejectsPhysicalDelivery` refuses the write.
	static func tierOneDelivery(policy: String, requestedDelivery: String?) -> String {
		if requestedDelivery == "l2" { return "l2" }
		if requestedDelivery == "hid" { return "hid" }
		if requestedDelivery == "pid" || policy == "default" || policy == "background" || policy == "background_text" || policy == "ax_only" {
			return "pid"
		}
		return "hid"
	}

	static func rejectsPhysicalDelivery(policy: String, delivery: String) -> Bool {
		policy == "ax_only" && delivery == "hid"
	}
}

/// Pasteboard copy captured before a transient foreground dispatch.
struct PasteboardSnapshot {
	let changeCount: Int
	let items: [[NSPasteboard.PasteboardType: Data]]
}

/// Pure restore guards so self-tests can prove we never clobber the user's focus or
/// clipboard when they changed concurrently.
enum TransientRestorePolicy {
	static func shouldRestorePasteboard(
		snapshotChangeCount: Int,
		currentChangeCount: Int,
		contentDiffers: Bool
	) -> Bool {
		guard contentDiffers else { return false }
		return currentChangeCount == snapshotChangeCount
	}

	static func shouldRestoreFrontmost(
		originalPid: pid_t?,
		targetPid: pid_t,
		currentPid: pid_t?,
		userActive: Bool = false
	) -> Bool {
		guard !userActive else { return false }
		guard let originalPid, originalPid != targetPid else { return false }
		guard let currentPid else { return true }
		if currentPid == originalPid { return false }
		return currentPid == targetPid
	}
}

/// Snapshots frontmost app + pasteboard and restores them after a transient foreground
/// dispatch. Callers keep the restore in a `defer` so an error path cannot leak focus.
final class TransientForegroundSession {
	private let originalPid: pid_t?
	private let originalBundleId: String?
	private let pasteboardSnapshot: PasteboardSnapshot?

	init() {
		let frontmost = NSWorkspace.shared.frontmostApplication
		originalPid = frontmost?.processIdentifier
		originalBundleId = frontmost?.bundleIdentifier
		pasteboardSnapshot = TransientForegroundSession.capturePasteboard()
	}

	struct RestoreOutcome {
		let frontmostRestored: Bool
		let pasteboardRestored: Bool
		var restored: Bool { frontmostRestored || pasteboardRestored }
	}

	/// Restores frontmost + pasteboard after a transient foreground dispatch.
	/// Activation goes through the caller's takeover-admitted closure, and the result
	/// is confirmed by reading `frontmostApplication` back instead of trusting
	/// `activate()`. Pasteboard writes re-check the change count immediately before
	/// `clearContents()` so a concurrent user copy is preserved.
	@discardableResult
	func restore(
		targetPid: pid_t,
		activate: (NSRunningApplication) -> Bool,
		userActive: () -> Bool
	) -> RestoreOutcome {
		let currentFrontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
		var frontmostRestored = false
		if TransientRestorePolicy.shouldRestoreFrontmost(
			originalPid: originalPid,
			targetPid: targetPid,
			currentPid: currentFrontmostPid,
			userActive: userActive()
		),
			let originalPid,
			let app = NSRunningApplication(processIdentifier: originalPid),
			!app.isTerminated,
			activate(app)
		{
			let deadline = Date().addingTimeInterval(0.3)
			repeat {
				if NSWorkspace.shared.frontmostApplication?.processIdentifier == originalPid {
					frontmostRestored = true
					break
				}
				usleep(10_000)
			} while Date() < deadline
		}

		var pasteboardRestored = false
		if let snapshot = pasteboardSnapshot {
			let pasteboard = NSPasteboard.general
			let currentItems = TransientForegroundSession.capturePasteboard()
			let currentChangeCount = pasteboard.changeCount
			let differs = currentItems.map { !TransientForegroundSession.sameItems($0.items, snapshot.items) } ?? true
			if TransientRestorePolicy.shouldRestorePasteboard(
				snapshotChangeCount: snapshot.changeCount,
				currentChangeCount: currentChangeCount,
				contentDiffers: differs || currentChangeCount != snapshot.changeCount
			) {
				pasteboardRestored = TransientForegroundSession.writePasteboard(snapshot, expectedChangeCount: currentChangeCount)
			}
		}
		return RestoreOutcome(frontmostRestored: frontmostRestored, pasteboardRestored: pasteboardRestored)
	}

	private static let pasteboardByteLimit = 16 * 1024 * 1024

	private static func capturePasteboard() -> PasteboardSnapshot? {
		let pasteboard = NSPasteboard.general
		let changeCount = pasteboard.changeCount
		var total = 0
		var items: [[NSPasteboard.PasteboardType: Data]] = []
		for item in pasteboard.pasteboardItems ?? [] {
			var entries: [NSPasteboard.PasteboardType: Data] = [:]
			for type in item.types {
				guard let data = item.data(forType: type) else { continue }
				total += data.count
				if total > pasteboardByteLimit { return nil }
				entries[type] = data
			}
			if !entries.isEmpty { items.append(entries) }
		}
		return PasteboardSnapshot(changeCount: changeCount, items: items)
	}

	private static func sameItems(
		_ lhs: [[NSPasteboard.PasteboardType: Data]],
		_ rhs: [[NSPasteboard.PasteboardType: Data]]
	) -> Bool {
		guard lhs.count == rhs.count else { return false }
		for (left, right) in zip(lhs, rhs) {
			guard left.count == right.count else { return false }
			for (type, data) in left where right[type] != data {
				return false
			}
		}
		return true
	}

	private static func writePasteboard(_ snapshot: PasteboardSnapshot, expectedChangeCount: Int) -> Bool {
		let pasteboard = NSPasteboard.general
		guard pasteboard.changeCount == expectedChangeCount else { return false }
		var objects: [NSPasteboardItem] = []
		for entries in snapshot.items {
			let item = NSPasteboardItem()
			for (type, data) in entries {
				item.setData(data, forType: type)
			}
			objects.append(item)
		}
		pasteboard.clearContents()
		return pasteboard.writeObjects(objects)
	}
}
