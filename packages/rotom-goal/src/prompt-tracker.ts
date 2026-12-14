import { createHash, randomUUID } from "node:crypto";
import {
	appendGoalPromptMarker,
	extractContinuationMarker,
	extractGoalPromptMarker,
} from "./markers.js";
import type { ActiveGoal } from "./persistence.js";
import type { ContinuationTicket } from "./runtime-state.js";

export interface PendingGoalPrompt {
	goalId: string;
	resetSafetyEpoch: boolean;
	fingerprint: string;
	prompt: string;
}

export interface PendingNonGoalInput {
	behavior: "steer" | "followUp";
	fingerprint: string;
	resetSafetyEpoch: boolean;
}

const MAX_CANCELLED_CONTINUATION_PROMPTS = 20;
const MAX_PENDING_GOAL_PROMPTS = 20;
const MAX_PENDING_NON_GOAL_INPUTS = 20;

export class GoalPromptTracker {
	pendingGoalPromptMarkers = new Map<string, PendingGoalPrompt>();
	claimedGoalPromptMarkers = new Map<string, string>();
	cancelledGoalPromptMarkers = new Map<string, string>();
	cancelledContinuationMarkers = new Map<string, string>();
	claimedContinuationMarkers = new Map<string, string>();
	pendingNonGoalInputs: PendingNonGoalInput[] = [];

	clearContinuationMarkers() {
		this.cancelledContinuationMarkers.clear();
		this.claimedContinuationMarkers.clear();
	}

	clearPendingGoalPrompts() {
		this.pendingGoalPromptMarkers.clear();
		this.claimedGoalPromptMarkers.clear();
		this.cancelledGoalPromptMarkers.clear();
		this.pendingNonGoalInputs = [];
	}

	clearSettledTracking() {
		this.pendingNonGoalInputs = [];
		this.claimedGoalPromptMarkers.clear();
		this.claimedContinuationMarkers.clear();
	}

	rememberPendingGoalPrompt(goalId: string, prompt: string, resetSafetyEpoch: boolean) {
		const marker = randomUUID();
		const ownedPrompt = appendGoalPromptMarker(prompt, marker);
		this.pendingGoalPromptMarkers.set(marker, {
			goalId,
			resetSafetyEpoch,
			fingerprint: inputFingerprint(ownedPrompt),
			prompt: ownedPrompt,
		});
		if (this.pendingGoalPromptMarkers.size > MAX_PENDING_GOAL_PROMPTS) {
			const oldest = this.pendingGoalPromptMarkers.keys().next().value;
			if (oldest) this.pendingGoalPromptMarkers.delete(oldest);
		}
		return { marker, prompt: ownedPrompt };
	}

	consumeOwnedGoalPrompt(prompt: string) {
		const marker = extractGoalPromptMarker(prompt);
		if (!marker) return undefined;
		const pending = this.pendingGoalPromptMarkers.get(marker);
		if (!pending || !preservesOwnedPromptAtTerminalBoundary(prompt, pending.prompt)) {
			return undefined;
		}
		this.pendingGoalPromptMarkers.delete(marker);
		this.rememberClaimedGoalPromptMarker(marker, inputFingerprint(prompt));
		return pending;
	}

	consumeCancelledGoalPrompt(prompt: string) {
		const marker = extractGoalPromptMarker(prompt);
		if (!marker) return false;
		const cancelledPrompt = this.cancelledGoalPromptMarkers.get(marker);
		if (!cancelledPrompt || !preservesOwnedPromptAtTerminalBoundary(prompt, cancelledPrompt)) {
			return false;
		}
		this.cancelledGoalPromptMarkers.delete(marker);
		return true;
	}

	consumeCancelledContinuationPrompt(prompt: string) {
		const marker = extractContinuationMarker(prompt);
		if (!marker) return false;
		const cancelledPrompt = this.cancelledContinuationMarkers.get(marker);
		if (!cancelledPrompt || !preservesOwnedPromptAtTerminalBoundary(prompt, cancelledPrompt)) {
			return false;
		}
		this.cancelledContinuationMarkers.delete(marker);
		return true;
	}

	acceptOwnedInputBoundary(prompt: string, continuationDelivery?: ContinuationTicket) {
		const fingerprint = inputFingerprint(prompt);
		const goalMarker = extractGoalPromptMarker(prompt);
		if (goalMarker) {
			const pending = this.pendingGoalPromptMarkers.get(goalMarker);
			if (pending && preservesOwnedPromptAtTerminalBoundary(prompt, pending.prompt)) return true;
			if (this.claimedGoalPromptMarkers.get(goalMarker) === fingerprint) return true;
		}
		const continuationMarker = extractContinuationMarker(prompt);
		if (!continuationMarker) return false;
		if (
			continuationDelivery?.marker === continuationMarker &&
			preservesOwnedPromptAtTerminalBoundary(prompt, continuationDelivery.prompt)
		) {
			return true;
		}
		return this.claimedContinuationMarkers.get(continuationMarker) === fingerprint;
	}

	supersedeOwnedInputCollision(
		prompt: string,
		continuationIntent: ContinuationTicket | undefined,
		continuationDelivery: ContinuationTicket | undefined,
		cancelContinuationWork: () => void,
	) {
		const fingerprint = inputFingerprint(prompt);
		const goalMarker = extractGoalPromptMarker(prompt);
		if (goalMarker) {
			const pending = this.pendingGoalPromptMarkers.get(goalMarker);
			if (pending && pending.fingerprint !== fingerprint) {
				this.pendingGoalPromptMarkers.delete(goalMarker);
				this.rememberCancelledGoalPromptMarker(goalMarker, pending.prompt);
			}
			this.claimedGoalPromptMarkers.delete(goalMarker);
		}
		const continuationMarker = extractContinuationMarker(prompt);
		if (!continuationMarker) return;
		if (
			(continuationDelivery?.marker === continuationMarker &&
				!preservesOwnedPromptAtTerminalBoundary(prompt, continuationDelivery.prompt)) ||
			continuationIntent?.marker === continuationMarker
		) {
			cancelContinuationWork();
		}
		this.claimedContinuationMarkers.delete(continuationMarker);
	}

	hasOwnedPromptBoundary(prompt: string, continuationDelivery?: ContinuationTicket) {
		const fingerprint = inputFingerprint(prompt);
		const goalMarker = extractGoalPromptMarker(prompt);
		if (goalMarker) {
			const pending = this.pendingGoalPromptMarkers.get(goalMarker);
			if (
				(pending && preservesOwnedPromptAtTerminalBoundary(prompt, pending.prompt)) ||
				this.claimedGoalPromptMarkers.get(goalMarker) === fingerprint
			) {
				return true;
			}
		}
		const continuationMarker = extractContinuationMarker(prompt);
		if (!continuationMarker) return false;
		return (
			(continuationDelivery?.marker === continuationMarker &&
				preservesOwnedPromptAtTerminalBoundary(prompt, continuationDelivery.prompt)) ||
			this.claimedContinuationMarkers.get(continuationMarker) === fingerprint
		);
	}

	consumeStaleOwnedGoalPrompt(prompt: string, activeGoal?: ActiveGoal) {
		const marker = extractGoalPromptMarker(prompt);
		if (!marker) return false;
		const pending = this.pendingGoalPromptMarkers.get(marker);
		if (!pending || !preservesOwnedPromptAtTerminalBoundary(prompt, pending.prompt)) return false;
		if (activeGoal?.id === pending.goalId && activeGoal.status === "active") {
			return false;
		}
		this.pendingGoalPromptMarkers.delete(marker);
		return true;
	}

	noteQueuedNonGoalInput(prompt: string, behavior: "steer" | "followUp", resetSafetyEpoch = false) {
		this.pendingNonGoalInputs.push({
			behavior,
			fingerprint: inputFingerprint(prompt),
			resetSafetyEpoch,
		});
		if (this.pendingNonGoalInputs.length > MAX_PENDING_NON_GOAL_INPUTS) {
			this.pendingNonGoalInputs.shift();
		}
	}

	consumeQueuedNonGoalInput(prompt: string, allowDeliveryFallback = true) {
		if (typeof prompt !== "string") return undefined;
		const fingerprint = inputFingerprint(prompt);
		// Pi delivers steers before follow-ups. Prefer a matching steer even when an
		// identical follow-up was queued first so it cannot steal follow-up ownership.
		const steerIndex = this.pendingNonGoalInputs.findIndex(
			(pending) => pending.behavior === "steer" && pending.fingerprint === fingerprint,
		);
		const exactIndex =
			steerIndex >= 0
				? steerIndex
				: this.pendingNonGoalInputs.findIndex(
						(pending) => pending.behavior === "followUp" && pending.fingerprint === fingerprint,
					);
		if (exactIndex >= 0) return this.pendingNonGoalInputs.splice(exactIndex, 1)[0];
		if (!allowDeliveryFallback) return undefined;

		// Skills, templates, and later input handlers can transform the raw text after
		// pi-goal records it. Fall back to Pi's delivery priority as a bounded marker:
		// steers drain before follow-ups, and settlement clears stale entries.
		const fallbackSteerIndex = this.pendingNonGoalInputs.findIndex(
			(pending) => pending.behavior === "steer",
		);
		const fallbackIndex =
			fallbackSteerIndex >= 0
				? fallbackSteerIndex
				: this.pendingNonGoalInputs.findIndex((pending) => pending.behavior === "followUp");
		if (fallbackIndex < 0) return undefined;
		return this.pendingNonGoalInputs.splice(fallbackIndex, 1)[0];
	}

	consumeQueuedNonGoalFollowUpForAgentStart() {
		// A pending steer owns the next intra-run boundary. Do not let a later
		// follow-up suppress cleanup until all earlier-priority steers have started.
		if (this.pendingNonGoalInputs.some((pending) => pending.behavior === "steer")) return false;
		const index = this.pendingNonGoalInputs.findIndex((pending) => pending.behavior === "followUp");
		if (index < 0) return false;
		this.pendingNonGoalInputs.splice(index, 1);
		return true;
	}

	markContinuationStarted(
		prompt: string,
		continuationDelivery: ContinuationTicket | undefined,
		clearDelivery: () => void,
		cancelContinuationWork: () => void,
	) {
		const marker = extractContinuationMarker(prompt);
		if (!marker) {
			// A user, retry, or another extension started newer work. Cancel both an
			// unsent intent and a delivery that may have lost the non-atomic idle race;
			// the newer work's agent_end will record a fresh intent.
			cancelContinuationWork();
			return undefined;
		}
		const fingerprint = inputFingerprint(prompt);
		if (continuationDelivery?.marker === marker) {
			if (preservesOwnedPromptAtTerminalBoundary(prompt, continuationDelivery.prompt)) {
				clearDelivery();
				this.rememberClaimedContinuationMarker(marker, prompt);
				return marker.split(":", 1)[0];
			}
		}
		const cancelledPrompt = this.cancelledContinuationMarkers.get(marker);
		if (
			this.claimedContinuationMarkers.get(marker) === fingerprint ||
			(cancelledPrompt && preservesOwnedPromptAtTerminalBoundary(prompt, cancelledPrompt))
		) {
			return marker.split(":", 1)[0];
		}
		cancelContinuationWork();
		return undefined;
	}

	rememberCancelledContinuationMarker(ticket: ContinuationTicket) {
		this.cancelledContinuationMarkers.set(ticket.marker, ticket.prompt);
		if (this.cancelledContinuationMarkers.size <= MAX_CANCELLED_CONTINUATION_PROMPTS) return;
		const oldest = this.cancelledContinuationMarkers.keys().next().value;
		if (oldest) this.cancelledContinuationMarkers.delete(oldest);
	}

	private rememberCancelledGoalPromptMarker(marker: string, prompt: string) {
		this.cancelledGoalPromptMarkers.set(marker, prompt);
		if (this.cancelledGoalPromptMarkers.size <= MAX_PENDING_GOAL_PROMPTS) return;
		const oldest = this.cancelledGoalPromptMarkers.keys().next().value;
		if (oldest) this.cancelledGoalPromptMarkers.delete(oldest);
	}

	private rememberClaimedGoalPromptMarker(marker: string, fingerprint: string) {
		this.claimedGoalPromptMarkers.set(marker, fingerprint);
		if (this.claimedGoalPromptMarkers.size <= MAX_PENDING_GOAL_PROMPTS) return;
		const oldest = this.claimedGoalPromptMarkers.keys().next().value;
		if (oldest) this.claimedGoalPromptMarkers.delete(oldest);
	}

	private rememberClaimedContinuationMarker(marker: string, prompt: string) {
		this.claimedContinuationMarkers.set(marker, inputFingerprint(prompt));
		if (this.claimedContinuationMarkers.size <= MAX_CANCELLED_CONTINUATION_PROMPTS) return;
		const oldest = this.claimedContinuationMarkers.keys().next().value;
		if (oldest) this.claimedContinuationMarkers.delete(oldest);
	}
}

function preservesOwnedPromptAtTerminalBoundary(prompt: string, ownedPrompt: string) {
	// Earlier input handlers may prefix a live pi-goal message before this runtime
	// can fingerprint it. Require the complete generated prompt as the terminal
	// boundary so a quoted marker or text appended by an external sender is not owned.
	return prompt === ownedPrompt || prompt.endsWith(ownedPrompt);
}

function inputFingerprint(prompt: unknown) {
	return createHash("sha256")
		.update(typeof prompt === "string" ? prompt : "", "utf8")
		.digest("hex");
}
