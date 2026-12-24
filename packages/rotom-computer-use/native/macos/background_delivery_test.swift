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
		check("default-escalates-background-dropped", decide("default", error: "background_dropped", nonAX: false).escalateToForeground)
		check("default-escalates-l2-unavailable", decide("default", error: "l2_unavailable", nonAX: false).escalateToForeground)
		check("default-does-not-escalate-stale-ref", !decide("default", error: "stale_ref", nonAX: true).escalateToForeground)
		check("default-never-replays-non-ax-didnt", !decide("default", outcome: "didnt", nonAX: true).escalateToForeground)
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

		check("pasteboard-identical-skipped", !TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 4, contentDiffers: false))
		check("pasteboard-same-count-restores", TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 4, contentDiffers: true))
		check("pasteboard-user-change-preserved", !TransientRestorePolicy.shouldRestorePasteboard(snapshotChangeCount: 4, currentChangeCount: 7, contentDiffers: true))

		check("frontmost-same-target-restores", TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 202))
		check("frontmost-no-current-restores", TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: nil))
		check("frontmost-already-original", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 101))
		check("frontmost-original-is-target", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 202, targetPid: 202, currentPid: 202))
		check("frontmost-user-switched-preserved", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 303))
		check("frontmost-missing-original", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: nil, targetPid: 202, currentPid: 202))
		check("frontmost-user-active-preserved", !TransientRestorePolicy.shouldRestoreFrontmost(originalPid: 101, targetPid: 202, currentPid: 202, userActive: true))

		// Finding 7: ax_only must never pick HID tier one; explicit hid is rejected.
		check("policy-ax-only-no-delivery-is-pid", BackgroundDeliveryPolicy.tierOneDelivery(policy: "ax_only", requestedDelivery: nil) == "pid")
		check("policy-ax-only-pid-is-pid", BackgroundDeliveryPolicy.tierOneDelivery(policy: "ax_only", requestedDelivery: "pid") == "pid")
		check("policy-ax-only-explicit-hid-still-hid", BackgroundDeliveryPolicy.tierOneDelivery(policy: "ax_only", requestedDelivery: "hid") == "hid")
		check("policy-ax-only-rejects-hid", BackgroundDeliveryPolicy.rejectsPhysicalDelivery(policy: "ax_only", delivery: "hid"))
		check("policy-default-allows-hid", !BackgroundDeliveryPolicy.rejectsPhysicalDelivery(policy: "default", delivery: "hid"))
		check("policy-default-tier-one-pid", BackgroundDeliveryPolicy.tierOneDelivery(policy: "default", requestedDelivery: nil) == "pid")
		check("policy-l2-wins", BackgroundDeliveryPolicy.tierOneDelivery(policy: "ax_only", requestedDelivery: "l2") == "l2")

		print("background-delivery failures=\(failures)")
		return failures
	}
}
