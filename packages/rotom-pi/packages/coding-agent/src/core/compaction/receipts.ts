import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";

/**
 * The checkpoint carries the successful attempts. Keep other receipts even
 * when a retry succeeds, a split sibling fails late or validation rejects it.
 */
export function foregroundReceipts(stream: StreamFn, record: (usage: Usage) => void) {
	const pending: Usage[] = [];
	let rejected = false;
	const metered: StreamFn = async (model, context, options) => {
		const response = await stream(model, context, options);
		void response
			.result()
			.then(({ usage, stopReason }) => {
				if (!usage || !(usage.totalTokens || usage.input || usage.cacheRead || usage.cacheWrite || usage.output))
					return;
				if (stopReason !== "stop" || rejected) record(usage);
				else pending.push(usage);
			})
			.catch(() => {});
		return response;
	};
	return {
		stream: metered,
		reject() {
			rejected = true;
			for (const receipt of pending.splice(0)) record(receipt);
		},
	};
}
