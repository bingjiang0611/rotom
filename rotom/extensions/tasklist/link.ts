// Background publishes running jobs on this symbol; this list publishes the ids it
// is already showing, so the jobs row does not paint them a second time. The two
// extensions do not import each other: the product loads Background from its
// vendored copy, and Symbol.for is the only shared identity.
export const RUNNING_JOBS = Symbol.for("pi-background.running");
export const CLAIMED_JOBS = Symbol.for("pi-tasklist.claimedJobs");

export type AttachedJob = { id: string; command: string; elapsed: string; detail: string };

export type RunningJobsApi = {
	list(): readonly unknown[];
	subscribe?(listener: () => void): () => void;
	open?(id: string): void;
	nudge?(): void;
};

export function readRunningApi(): RunningJobsApi | undefined {
	const api = (globalThis as Record<symbol, unknown>)[RUNNING_JOBS];
	if (!api || typeof api !== "object" || typeof (api as RunningJobsApi).list !== "function") return;
	return api as RunningJobsApi;
}

export function readRunningJobs(): AttachedJob[] {
	const api = readRunningApi();
	if (!api) return [];
	let list: unknown;
	try {
		list = api.list();
	} catch {
		return [];
	}
	if (!Array.isArray(list)) return [];
	const jobs: AttachedJob[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const { id, command, elapsed, detail } = item as Record<string, unknown>;
		if (typeof id !== "string" || !/^job\d+$/.test(id)) continue;
		jobs.push({
			id,
			command: typeof command === "string" ? command : "",
			elapsed: typeof elapsed === "string" ? elapsed : "",
			detail: typeof detail === "string" ? detail : "",
		});
	}
	return jobs;
}

export function jobIdsIn(title: string): string[] {
	return [...title.matchAll(/\bjob\d+\b/g)].map(match => match[0]);
}

/** First step that names a running job owns it. A later mention does not draw it again. */
export function attachJobs(steps: readonly { title: string }[], jobs: readonly AttachedJob[]): Map<number, AttachedJob[]> {
	const byId = new Map(jobs.map(job => [job.id, job]));
	const used = new Set<string>();
	const attached = new Map<number, AttachedJob[]>();
	steps.forEach((step, index) => {
		const rows: AttachedJob[] = [];
		for (const id of jobIdsIn(step.title)) {
			const job = byId.get(id);
			if (!job || used.has(id)) continue;
			used.add(id);
			rows.push(job);
		}
		if (rows.length) attached.set(index, rows);
	});
	return attached;
}
