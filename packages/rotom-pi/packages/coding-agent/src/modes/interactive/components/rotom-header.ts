import { type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Chalk } from "chalk";
import { theme } from "../theme/theme.ts";

// Heat Rotom badge (D-ROTOM-STARTUP-08): 28×18 pixels / 28×9 cells on a strict 1:1
// half-block grid. 11-color hue-shifted palette (highlights warm yellow, shadows cool
// burgundy/indigo) with a single top-left light source, selective outline, smooth 4×4
// oval eyes, smoked-glass oven door with diagonal reflection, plump plasma mittens and
// two-tone feet. Same-color vertical pairs use solid background cells to avoid glyph seams.
export const ROTOM_PIXELS = [
	".............hr.............",
	"............hYOr............",
	"..hhh......hYOOr.......hhh..",
	".hWWhh..hhhYYOOOOrrr..hrrWh.",
	"hWWrrhhhYYYOOOOOOOOorhrrWWrh",
	"hWWrrhhhOWWOOOOOOWWoohrrrWWr",
	"hWrrrrhhWhrWOOOOWhrWorrrrrWr",
	".rrrrrhhWrrWOOOOWrrWorrrrrrk",
	"..krrrrrOWWOOWWOOWWorrrrrkk.",
	"...kkkrrbbbbbbbbbbbbkrkkkk..",
	".......hbmggggccggmbk.......",
	".......hbmgggccgggmbk.......",
	".......rbmggccggggmbk.......",
	".......rbmgccgggggmbk.......",
	".......kbbbbbbbbbbbbk.......",
	"........kOOOOOOOOook........",
	".........kOOk..kOok.........",
	"..........kk....kk..........",
] as const;

export function renderRotomSprite(): string[] {
	const color = new Chalk({ level: theme.getColorMode() === "truecolor" ? 3 : 2 });
	const palette: Record<string, string> = {
		Y: "#ffbd4a", // top-left sunlit orange highlight
		O: "#f28522", // primary oven orange
		o: "#c7481c", // shadow burnt orange
		W: "#fff7e6", // warm cream white (eye sclera, smirk, flame core)
		h: "#f54c22", // sunlit vermilion-red (top-left selective outline / plasma)
		r: "#c91f28", // primary plasma red / eye irises
		k: "#7d162c", // shaded wine-crimson selective outline (bottom-right)
		b: "#1f1d2b", // dark indigo-charcoal oven door frame
		m: "#3b3a4d", // muted slate door bezel
		g: "#6f7f8c", // smoked appliance glass
		c: "#bfcdd6", // diagonal specular glass reflection
	};
	const lines: string[] = [];
	for (let y = 0; y < ROTOM_PIXELS.length; y += 2) {
		let line = "";
		for (let x = 0; x < ROTOM_PIXELS[0].length; x++) {
			const top = palette[ROTOM_PIXELS[y]?.[x] ?? "."];
			const bottom = palette[ROTOM_PIXELS[y + 1]?.[x] ?? "."];
			line += top
				? bottom
					? top === bottom
						? color.bgHex(top)(" ")
						: color.hex(top).bgHex(bottom)("▀")
					: color.hex(top)("▀")
				: bottom
					? color.hex(bottom)("▄")
					: " ";
		}
		lines.push(line);
	}
	return lines;
}

export interface RotomHeaderState {
	version: string;
	model?: string;
	expandHint: string;
	expandedHelp: string;
}

interface ExpandableResource extends Component {
	setExpanded(expanded: boolean): void;
}

function oneLine(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

export class RotomHeader implements Component {
	private readonly getState: () => RotomHeaderState;
	private expanded: boolean;
	private resources: readonly ExpandableResource[] | undefined;

	constructor(getState: () => RotomHeaderState, expanded = false) {
		this.getState = getState;
		this.expanded = expanded;
	}

	// These are the existing loaded-resource components, not a second discovery or formatting path.
	// Undefined means binding/reloading; an empty array means a completed, empty listing.
	setResources(resources: readonly ExpandableResource[] | undefined): void {
		this.resources = resources;
		this.setExpanded(this.expanded);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const resource of this.resources ?? []) resource.setExpanded(expanded);
	}

	invalidate(): void {
		for (const resource of this.resources ?? []) resource.invalidate();
	}

	private renderResources(width: number): readonly string[] {
		if (!this.resources?.length) {
			return new Text(
				theme.fg("dim", this.resources ? "No context, skills or extensions" : "Loading resources…"),
				0,
				0,
			).render(width);
		}
		return this.resources.flatMap((resource, index) => [...(index > 0 ? [""] : []), ...resource.render(width)]);
	}

	render(width: number): string[] {
		if (width < 1) return [];
		const state = this.getState();
		const title = `${theme.bold(theme.fg("accent", "rotom"))} ${theme.fg("muted", `v${oneLine(state.version)}`)}`;
		const lines = [title, ""];
		// The 28-wide badge needs room for a readable resource column, so it appears at 52+
		// columns; narrower panes fall back to text only.
		if (width >= 52 && !this.expanded) {
			const leftWidth = 29;
			const left = ["", ...renderRotomSprite().map((line) => ` ${line}`)];
			const right = this.renderResources(Math.min(width, 111) - leftWidth - 2);
			for (let i = 0; i < Math.max(left.length, right.length); i++) {
				const badge = left[i] ?? "";
				lines.push(`${badge}${" ".repeat(leftWidth - visibleWidth(badge))}  ${right[i] ?? ""}`);
			}
		} else {
			// Small panes omit the badge instead of stacking a large face. Expanded paths use the full width.
			lines.push(...this.renderResources(width));
		}
		if (!state.model) lines.push(theme.fg("muted", "No model selected · /login · /model"));
		if (this.expanded) lines.push("", ...new Text(state.expandedHelp, 1, 0).render(width));
		else lines.push(theme.fg("dim", `${oneLine(state.expandHint)} details`));
		return lines.map((line) => truncateToWidth(line, width));
	}
}
