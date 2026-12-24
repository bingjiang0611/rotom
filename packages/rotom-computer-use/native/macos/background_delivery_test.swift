import Foundation

/// Deterministic checks for two-tier delivery decisions and transient restore guards.
enum BackgroundDeliverySelfTest {
	static func run() -> Int {
		var failures = 0
		func check(_ name: String, _ ok: Bool) {
			print("case \(name) \(ok ? "pass" : "FAIL")")
			if !ok { failures += 1 }
		}

		func decide(_ policy: String, outcome: String? = nil, error: String? = nil, nonAX: Bool = true) -> TwoTierDecision {
			BackgroundDeliveryPolicy.decideTwoTierDelivery(policy: policy, backgroundOutcome: outcome, errorCode: error, targetIsNonAX: nonAX)
		}

		check("default-escalates-foreground-required", decide("default", error: "foreground_required", nonAX: false).escalateToForeground)
		check("default-escalates-l2-unavailable", decide("default", error: "l2_unavailable", nonAX: false).escalateToForeground)
		check("default-does-not-escalate-stale-ref", !decide("default", error: "stale_ref", nonAX: true).escalateToForeground)
		check("default-escalates-non-ax-didnt", decide("default", outcome: "didnt", nonAX: true).escalateToForeground)
		check("default-keeps-ax-didnt", !decide("default", outcome: "didnt", nonAX: false).escalateToForeground)
		check("default-never-replays-unknown", !decide("default", outcome: "unknown", nonAX: true).escalateToForeground)
		check("default-keeps-worked", !decide("default", outcome: "worked", nonAX: true).escalateToForeground)
		for policy in ["ax_only", "background", "background_text"] {
			check("\(policy)-never-escalates-foreground-required", !decide(policy, error: "foreground_required").escalateToForeground)
			check("\(policy)-never-escalates-non-ax-didnt", !decide(policy, outcome: "didnt", nonAX: true).escalateToForeground)
			check("\(policy)-never-escalates-l2-unavailable", !decide(policy, error: "l2_unavailable").escalateToForeground)
		}

		check("non-ax-web-area", BackgroundDeliveryPolicy.isNonAXTarget(bundleId: "com.apple.Safari", hasWebAreaAncestor: true, role: "AXButton"))
		check("non-ax-chrome-bundle", BackgroundDeliveryPolicy.isNonAXTarget(bundleId: "com.google.Chrome", hasWebAreaAncestor: false, role: "AXButton"))
		check("non-ax-electron-bundle", BackgroundDeliveryPolicy.isKnownNonAXBundle("com.microsoft.VSCode"))
		check("non-ax-jbr-bundle", BackgroundDeliveryPolicy.isKnownNonAXBundle("com.jetbrains.intellij"))
		check("ax-native-app", !BackgroundDeliveryPolicy.isNonAXTarget(bundleId: "com.apple.TextEdit", hasWebAreaAncestor: false, role: "AXButton"))

		check("pasteboard-identical-skipped", !TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 4, modifiedByUs: false, contentDiffers: false))
		check("pasteboard-same-count-restores", TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 4, modifiedByUs: false, contentDiffers: true))
		check("pasteboard-ours-restores", TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 7, modifiedByUs: true, contentDiffers: true))
		check("pasteboard-user-change-preserved", !TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 7, modifiedByUs: false, contentDiffers: true))

		check("frontmost-same-target-restores", TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 202))
		check("frontmost-no-current-restores", TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: nil))
		check("frontmost-already-original", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 101))
		check("frontmost-original-is-target", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 202, targetPid: 202, currentPid: 202))
		check("frontmost-user-switched-preserved", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 303))
		check("frontmost-missing-original", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: nil, targetPid: 202, currentPid: 202))

		print("background-delivery failures=\(failures)")
		return failures
	}
}
