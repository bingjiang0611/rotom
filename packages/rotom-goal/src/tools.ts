import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { notifyTerminal } from "./errors.js";
import {
	createGoalCompleteTool,
	goalCompletionMarkdown,
	MAX_GOAL_TEXT_LENGTH,
	renderGoalCompletion,
	toolContent,
} from "./goal-complete-tool.js";
import { runCompletionReview } from "./reviewer.js";
import {
	GOAL_BLOCKED_TOOL,
	GOAL_CONTINUE_TOOL,
	GOAL_WAIT_TOOL,
	type GoalRuntime,
	goalIdRejectionReason,
	MAX_GOAL_ID_LENGTH,
	truncateNotification,
} from "./runtime.js";
import {
	createGoalWait,
	MAX_GOAL_WAIT_DELAY_MS,
	MAX_GOAL_WAIT_REASON_LENGTH,
	MIN_GOAL_WAIT_DELAY_MS,
	resolveGoalWaitDelay,
} from "./wait.js";

export { goalCompletionMarkdown, renderGoalCompletion };

interface GoalBlockedDetails {
	goal: string;
	goal_id: string;
	reason: string;
	evidence: string;
	repeated_turns: number;
	needs_user_decision?: boolean;
}

interface GoalWaitDetails {
	goal: string;
	goal_id: string;
	reason: string;
	requested_resume_after_ms?: number;
	resume_after_ms?: number;
	resume_at?: number;
}

const MAX_BLOCKER_REASON_LENGTH = 1_000;
const MAX_BLOCKER_EVIDENCE_LENGTH = 4_000;

export function registerGoalTools(
	pi: ExtensionAPI,
	runtime: GoalRuntime,
	review = runCompletionReview,
) {
	pi.registerTool(
		defineTool({
			name: GOAL_CONTINUE_TOOL,
			label: "Goal Continue",
			defaultActive: false,
			description:
				"Optionally record one concrete next action for the next automatic Goal continuation. Use only with the latest active goal_id. Tool visibility alone does not activate Goal mode. This is planning data, not new permission or proof of progress. Goal continues automatically when this tool is omitted, and ordinary sibling tools may still execute.",
			parameters: Type.Object({
				goal_id: Type.String({ minLength: 1, maxLength: MAX_GOAL_ID_LENGTH }),
				next_action: Type.String({ minLength: 1, maxLength: 2000 }),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const nextAction = params.next_action.trim();
				if (
					!nextAction ||
					nextAction.length > 2000 ||
					!runtime.acceptContinuation(params.goal_id, nextAction)
				)
					return {
						content: toolContent(
							runtime.activeGoal
								? "Goal continuation rejected: no matching owned active run, or a decision already exists."
								: "Goal continuation rejected: no active goal.",
						),
						details: { goal_id: params.goal_id, next_action: nextAction },
						terminate: false,
					};
				return {
					content: toolContent("Next action recorded for the next automatic continuation."),
					details: { goal_id: params.goal_id, next_action: nextAction },
					terminate: false,
				};
			},
		}),
	);

	const goalCompleteTool = createGoalCompleteTool(pi, runtime, review);

	const goalBlockedTool = defineTool({
		name: GOAL_BLOCKED_TOOL,
		label: "Goal Blocked",
		defaultActive: false,
		description:
			"Stop an active /goal when the latest effective Goal contract supplies the matching current goal_id and either a user decision is required now or the same evidenced external blocker recurred for at least three consecutive Goal turns. Tool visibility alone does not activate Goal mode. Never call for ordinary uncertainty, incomplete work, or recoverable failures.",
		parameters: Type.Object({
			goal_id: Type.String({
				minLength: 1,
				maxLength: MAX_GOAL_ID_LENGTH,
				description: "The exact goal_id shown in the current active /goal prompt.",
			}),
			reason: Type.String({
				minLength: 1,
				maxLength: MAX_BLOCKER_REASON_LENGTH,
				description: "The specific user or external action required to unblock the goal.",
			}),
			evidence: Type.String({
				minLength: 1,
				maxLength: MAX_BLOCKER_EVIDENCE_LENGTH,
				description: "Concrete evidence from the repeated attempts that proves the impasse.",
			}),
			repeated_turns: Type.Integer({
				minimum: 1,
				description: "Number of separate turns spent trying to resolve this same blocker.",
			}),
			needs_user_decision: Type.Optional(
				Type.Boolean({
					description:
						"Set true only when missing user authorization or a critical user-owned decision prevents the affected action.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const blockedGoal = runtime.activeGoal;
			const goal = blockedGoal?.text ?? "unknown goal";
			const requestedGoalId = typeof params.goal_id === "string" ? params.goal_id.trim() : "";
			const reason = typeof params.reason === "string" ? params.reason.trim() : "";
			const evidence = typeof params.evidence === "string" ? params.evidence.trim() : "";
			const repeatedTurns =
				typeof params.repeated_turns === "number" ? params.repeated_turns : Number.NaN;
			const needsUserDecision = params.needs_user_decision === true;
			const details = () =>
				blockerDetails(
					goal,
					requestedGoalId,
					reason,
					evidence,
					repeatedTurns,
					needsUserDecision,
				);
			const reject = (rejectionReason: string, terminate = false) => {
				const rejection = `goal_blocked rejected: ${rejectionReason}.`;
				notifyTerminal(ctx.ui, rejection, "warning");
				return {
					content: toolContent(rejection),
					details: details(),
					...(terminate ? { terminate: true as const } : {}),
				};
			};

			if (!blockedGoal) return reject("no active goal");
			if (!runtime.canRecordGoalUsage()) {
				return reject("current run does not own the active goal");
			}
			const staleGoalRejection = goalIdRejectionReason(blockedGoal, requestedGoalId);
			if (staleGoalRejection) return reject(staleGoalRejection);
			if (blockedGoal.status !== "active") {
				return reject(`goal is ${blockedGoal.status}, not active`);
			}
			if (!runtime.ownsWorkflow(blockedGoal))
				return reject("active Goal no longer owns its workflow");
			if (!reason) return reject("reason is empty");
			if (reason.length > MAX_BLOCKER_REASON_LENGTH) return reject("reason is too long");
			if (!evidence) return reject("evidence is empty");
			if (evidence.length > MAX_BLOCKER_EVIDENCE_LENGTH) return reject("evidence is too long");
			if (!Number.isInteger(repeatedTurns)) return reject("repeated_turns must be a whole number");
			if (!needsUserDecision && repeatedTurns < 3) {
				return reject("repeated_turns must be at least 3 unless needs_user_decision is true");
			}

			const stoppedGoal = runtime.stopActiveGoal(ctx, {
				kind: "blocker_report",
				expectedGoalId: blockedGoal.id,
				reason,
			});
			if (!stoppedGoal) return reject("active goal changed before blocker transition");
			notifyTerminal(ctx.ui, `Goal blocked: ${truncateNotification(reason)}`, "warning");

			return {
				content: toolContent(`Goal blocked: ${reason}`),
				details: details(),
				terminate: true,
			};
		},
	});

	const goalWaitTool = defineTool({
		name: GOAL_WAIT_TOOL,
		label: "Goal Wait",
		defaultActive: false,
		description: `Keep an active /goal quiet only when the latest effective Goal contract explicitly says Goal mode is active, supplies the matching current goal_id, and progress depends on an arranged external wake event or one safety deadline. Tool visibility alone does not activate Goal mode. Call goal_wait alone. Requests below ${MIN_GOAL_WAIT_DELAY_MS}ms are clamped to ${MIN_GOAL_WAIT_DELAY_MS}ms. Never call for ordinary unfinished work.`,
		parameters: Type.Object({
			goal_id: Type.String({
				minLength: 1,
				maxLength: MAX_GOAL_ID_LENGTH,
				description: "The exact goal_id shown in the current active /goal prompt.",
			}),
			reason: Type.String({
				minLength: 1,
				maxLength: MAX_GOAL_WAIT_REASON_LENGTH,
				description: "Why the goal is waiting and which external event should wake it.",
			}),
			resume_after_ms: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_GOAL_WAIT_DELAY_MS,
					description: `Optional safety deadline in milliseconds that requests one continuation if no wake message arrives. Values below ${MIN_GOAL_WAIT_DELAY_MS} are accepted but clamped to ${MIN_GOAL_WAIT_DELAY_MS}.`,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const activeGoal = runtime.activeGoal;
			const goal = activeGoal?.text ?? "unknown goal";
			const requestedGoalId = typeof params.goal_id === "string" ? params.goal_id.trim() : "";
			const reason = typeof params.reason === "string" ? params.reason.trim() : "";
			const resumeAfterMs =
				typeof params.resume_after_ms === "number" ? params.resume_after_ms : undefined;
			const reject = (rejectionReason: string) => {
				const rejection = `goal_wait rejected: ${rejectionReason}.`;
				notifyTerminal(ctx.ui, rejection, "warning");
				return {
					content: toolContent(rejection),
					details: waitDetails(goal, requestedGoalId, reason, resumeAfterMs),
				};
			};

			if (!activeGoal) return reject("no active goal");
			if (!runtime.canRecordGoalUsage()) {
				return reject("current run does not own the active goal");
			}
			const staleGoalRejection = goalIdRejectionReason(activeGoal, requestedGoalId);
			if (staleGoalRejection) return reject(staleGoalRejection);
			if (activeGoal.status !== "active") {
				return reject(`goal is ${activeGoal.status}, not active`);
			}
			if (!runtime.ownsWorkflow(activeGoal))
				return reject("active Goal no longer owns its workflow");
			if (activeGoal.waiting) return reject("goal is already waiting");
			if (!reason) return reject("reason is empty");
			if (reason.length > MAX_GOAL_WAIT_REASON_LENGTH) return reject("reason is too long");
			if (
				resumeAfterMs !== undefined &&
				(!Number.isInteger(resumeAfterMs) ||
					resumeAfterMs < 1 ||
					resumeAfterMs > MAX_GOAL_WAIT_DELAY_MS)
			) {
				return reject(`resume_after_ms must be a whole number from 1 to ${MAX_GOAL_WAIT_DELAY_MS}`);
			}

			const { requestedMs, effectiveMs } = resolveGoalWaitDelay(resumeAfterMs);
			const waiting = createGoalWait(reason, resumeAfterMs);
			const waitingGoal = runtime.enterGoalWait(ctx, activeGoal.id, waiting);
			if (!waitingGoal) return reject("active goal changed before waiting transition");
			const clamped = requestedMs !== undefined && effectiveMs !== requestedMs;
			notifyTerminal(ctx.ui, `Goal waiting: ${truncateNotification(reason)}`, "info");
			return {
				content: toolContent(
					clamped
						? `Goal waiting: ${reason}\nRequested resume_after_ms ${requestedMs} was clamped to ${effectiveMs}.`
						: `Goal waiting: ${reason}`,
				),
				details: waitDetails(
					goal,
					requestedGoalId,
					reason,
					effectiveMs,
					waiting.resumeAt,
					clamped ? requestedMs : undefined,
				),
				terminate: true,
			};
		},
	});

	pi.registerTool(goalCompleteTool);
	pi.registerTool(goalBlockedTool);
	pi.registerTool(goalWaitTool);
}

function blockerDetails(
	goal: string,
	goalId: string,
	reason: string,
	evidence: string,
	repeatedTurns: number,
	needsUserDecision: boolean,
): GoalBlockedDetails {
	return {
		goal: goal.slice(0, MAX_GOAL_TEXT_LENGTH),
		goal_id: goalId.slice(0, MAX_GOAL_ID_LENGTH),
		reason: reason.slice(0, MAX_BLOCKER_REASON_LENGTH),
		evidence: evidence.slice(0, MAX_BLOCKER_EVIDENCE_LENGTH),
		repeated_turns: Number.isFinite(repeatedTurns) ? repeatedTurns : 0,
		...(needsUserDecision ? { needs_user_decision: true } : {}),
	};
}

function waitDetails(
	goal: string,
	goalId: string,
	reason: string,
	resumeAfterMs: number | undefined,
	resumeAt?: number,
	requestedResumeAfterMs?: number,
): GoalWaitDetails {
	return {
		goal: goal.slice(0, MAX_GOAL_TEXT_LENGTH),
		goal_id: goalId.slice(0, MAX_GOAL_ID_LENGTH),
		reason: reason.slice(0, MAX_GOAL_WAIT_REASON_LENGTH),
		...(requestedResumeAfterMs === undefined
			? {}
			: { requested_resume_after_ms: requestedResumeAfterMs }),
		...(resumeAfterMs === undefined ? {} : { resume_after_ms: resumeAfterMs }),
		...(resumeAt === undefined ? {} : { resume_at: resumeAt }),
	};
}
