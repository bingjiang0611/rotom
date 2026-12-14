/**
 * Markdown rendering for `npm --prefix rotom/evals run loop -- unhobble`.
 * Kept separate from `unhobble.ts` so the scanners and report stay small and readable.
 */
import type { UnhobbleReport } from "./unhobble.ts";

const LOW_USAGE_FRICTION_THRESHOLD = 5;

function escapeCell(value: string): string {
	return value.replace(/[\r\n]+/gu, " ").replace(/\|/gu, "\\|").trim();
}

export function renderUnhobbleMarkdown(report: UnhobbleReport): string {
	const lines: string[] = [
		"# rotom loop unhobble",
		"",
		`Generated ${report.generatedAt} · static + ledger audit (read-only, zero model calls).`,
		"",
		"## Summary",
		"",
		"| Category | Count |",
		"| --- | ---: |",
		`| Shipped entries with unmeasured/inconclusive evidence | ${report.totals.unmeasuredShipped} |`,
		`| Hardcoded small token/context caps | ${report.totals.smallTokenCaps} |`,
		`| Prompt ALL-CAPS boosters | ${report.totals.allCapsBoosters} |`,
		`| Prompt fixed-cadence rules | ${report.totals.fixedCadence} |`,
		`| High prohibition-density files | ${report.totals.highProhibitionDensity} |`,
		`| Deferred-tools groups missing from search_tools | ${report.totals.deferredToolsMissing} |`,
		`| Friction reports (${report.friction.present ? "present" : "absent"}) | ${report.totals.frictionReports} |`,
		"",
		"## 1. Shipped ledger entries without measured improvement",
		"",
	];

	if (report.unmeasuredShipped.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| Priority | Date | Change | Evidence | Acceptance | ID | Title |",
			"| --- | --- | --- | --- | --- | --- | --- |",
			...report.unmeasuredShipped.map(
				(item) =>
					`| ${item.priority} | ${item.date} | ${item.change} | ${item.evidence} | ${item.hasAcceptance ? "yes" : "no"} | \`${item.id}\` | ${escapeCell(item.title)} |`,
			),
			"",
		);
	}

	lines.push("## 2. Hardcoded small token / context caps", "");
	if (report.smallTokenCaps.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| File | Line | Field | Value | Threshold | Snippet |",
			"| --- | ---: | --- | ---: | ---: | --- |",
			...report.smallTokenCaps.map(
				(item) =>
					`| \`${item.file}\` | ${item.line} | \`${item.field}\` | ${item.value} | <= ${item.threshold} | \`${escapeCell(item.snippet)}\` |`,
			),
			"",
		);
	}

	lines.push("## 3. Prompt anti-pattern signals", "");
	lines.push("### ALL-CAPS boosters (MUST / NEVER / ALWAYS / CRITICAL / IMPORTANT)", "");
	if (report.promptAntiPatterns.allCapsBoosters.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| File | Line | Matches | Snippet |",
			"| --- | ---: | --- | --- |",
			...report.promptAntiPatterns.allCapsBoosters.map(
				(item) => `| \`${item.file}\` | ${item.line} | ${item.matches.join(", ")} | \`${escapeCell(item.snippet)}\` |`,
			),
			"",
		);
	}

	lines.push("### Fixed cadence instructions (`every N tool calls`)", "");
	if (report.promptAntiPatterns.fixedCadence.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| File | Line | Match | Snippet |",
			"| --- | ---: | --- | --- |",
			...report.promptAntiPatterns.fixedCadence.map(
				(item) => `| \`${item.file}\` | ${item.line} | \`${escapeCell(item.match)}\` | \`${escapeCell(item.snippet)}\` |`,
			),
			"",
		);
	}

	lines.push("### High prohibition density (`never` / `do not`)", "");
	if (report.promptAntiPatterns.highProhibitionDensity.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| File | Prohibitions | Non-empty lines | Per 100 lines |",
			"| --- | ---: | ---: | ---: |",
			...report.promptAntiPatterns.highProhibitionDensity.map(
				(item) => `| \`${item.file}\` | ${item.prohibitions} | ${item.nonEmptyLines} | ${item.per100Lines} |`,
			),
			"",
		);
	}

	lines.push("## 4. Deferred-tools drift", "");
	if (report.deferredToolsDrift.status === "missing-file") {
		lines.push(`File not found: \`${report.deferredToolsDrift.file}\`.`, "");
	} else if (report.deferredToolsDrift.status === "ok") {
		lines.push(
			`OK: all ${report.deferredToolsDrift.declaredGroups.length} declared group(s) are covered by \`search_tools\`${report.deferredToolsDrift.dynamicFromGroups ? " (derived dynamically from DEFERRED_CAPABILITY_GROUPS)" : ""}.`,
			"",
		);
	} else {
		lines.push(
			`Drift detected in \`${report.deferredToolsDrift.file}\`: ${report.deferredToolsDrift.missingFromSearchTools.length} of ${report.deferredToolsDrift.declaredGroups.length} declared group(s) missing from \`search_tools\` description/guidelines.`,
			"",
			"| Missing group ID | Label | Tools |",
			"| --- | --- | --- |",
			...report.deferredToolsDrift.missingFromSearchTools.map(
				(group) => `| \`${group.id}\` | ${escapeCell(group.label)} | ${group.toolNames.map((t) => `\`${t}\``).join(", ")} |`,
			),
			"",
		);
	}

	lines.push("## 5. Unattended friction summary", "");
	if (!report.friction.present) {
		lines.push("No `friction.jsonl` found.", "");
	} else if (report.friction.total === 0) {
		lines.push("`friction.jsonl` exists but contains 0 valid reports (stale/unused).", "");
	} else {
		const flags: string[] = [];
		if (report.friction.stale) flags.push(`stale (${report.friction.daysSinceLastReport}d since last report)`);
		if (report.friction.lowUsage) flags.push(`low-usage (< ${LOW_USAGE_FRICTION_THRESHOLD} reports)`);
		lines.push(
			`${report.friction.total} report(s), ${report.friction.unique} unique fingerprint(s); last seen ${report.friction.lastSeen ?? "unknown"}${flags.length > 0 ? ` · flags: ${flags.join(", ")}` : ""}.`,
			"",
			"| Count | Sessions | Category | Component | Summary | Last seen |",
			"| ---: | ---: | --- | --- | --- | --- |",
			...report.friction.topClusters.map(
				(cluster) =>
					`| ${cluster.count} | ${cluster.sessions} | ${cluster.category} | \`${escapeCell(cluster.component)}\` | ${escapeCell(cluster.summary)} | ${cluster.lastSeen ? cluster.lastSeen.slice(0, 16) : "unknown"} |`,
			),
			"",
		);
	}

	return lines.join("\n");
}
