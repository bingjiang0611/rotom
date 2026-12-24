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
			if errorCode == "foreground_required" || errorCode == "l2_unavailable" {
				return TwoTierDecision(escalateToForeground: true, reason: errorCode)
			}
			return TwoTierDecision(escalateToForeground: false, reason: "error_\(errorCode)")
		}
		guard targetIsNonAX else {
			return TwoTierDecision(escalateToForeground: false, reason: "not_non_ax_target")
		}
		switch backgroundOutcome {
		case "didnt":
			return TwoTierDecision(escalateToForeground: true, reason: "background_didnt_on_non_ax")
		case "unknown":
			return TwoTierDecision(escalateToForeground: false, reason: "unknown_not_replayed")
		case "worked":
			return TwoTierDecision(escalateToForeground: false, reason: "worked")
		default:
			return TwoTierDecision(escalateToForeground: false, reason: "outcome_missing")
		}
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
		modifiedByUs: Bool,
		contentDiffers: Bool
	) -> Bool {
		guard contentDiffers else { return false }
		return currentChangeCount == snapshotChangeCount || modifiedByUs
	}

	static func shouldRestoreFrontmost(originalPid: pid_t?, targetPid: pid_t, currentPid: pid_t?) -> Bool {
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
	private var modifiedPasteboardByUs = false

	init() {
		let frontmost = NSWorkspace.shared.frontmostApplication
		originalPid = frontmost?.processIdentifier
		originalBundleId = frontmost?.bundleIdentifier
		pasteboardSnapshot = TransientForegroundSession.capturePasteboard()
	}

	/// Record that this dispatch intentionally changed the pasteboard, so restore is
	/// allowed even though `changeCount` no longer matches the snapshot.
	func notePasteboardModifiedByUs() {
		modifiedPasteboardByUs = true
	}

	struct RestoreOutcome {
		let frontmostRestored: Bool
		let pasteboardRestored: Bool
		var restored: Bool { frontmostRestored || pasteboardRestored }
	}

	@discardableResult
	func restore(targetPid: pid_t) -> RestoreOutcome {
		let currentFrontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
		var frontmostRestored = false
		if TransientRestorePolicy.shouldRestoreFrontmost(originalPid: originalPid, targetPid: targetPid, currentPid: currentFrontmostPid),
			let originalPid,
			let app = NSRunningApplication(processIdentifier: originalPid),
			!app.isTerminated
		{
			frontmostRestored = app.activate()
		}

		var pasteboardRestored = false
		if let snapshot = pasteboardSnapshot {
			let pasteboard = NSPasteboard.general
			let currentItems = TransientForegroundSession.capturePasteboard()
			let differs = currentItems.map { !TransientForegroundSession.sameItems($0.items, snapshot.items) } ?? true
			if TransientRestorePolicy.shouldRestorePasteboard(
				snapshotChangeCount: snapshot.changeCount,
				currentChangeCount: pasteboard.changeCount,
				modifiedByUs: modifiedPasteboardByUs,
				contentDiffers: differs || pasteboard.changeCount != snapshot.changeCount
			) {
				pasteboardRestored = TransientForegroundSession.writePasteboard(snapshot)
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

	private static func writePasteboard(_ snapshot: PasteboardSnapshot) -> Bool {
		let pasteboard = NSPasteboard.general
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
