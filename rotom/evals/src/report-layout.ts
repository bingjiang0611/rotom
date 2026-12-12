/** How many labeled sections a final report has.

The policy asks for short bold-labeled sections (`**Verification:** ...`). A label standing alone
on its line and a label opening a line of text are the same section, so the count accepts both,
plus markdown headings. */
export function labelCount(response: string): number {
	return (response.match(/^\s*(?:#{2,4} .+|\*\*[^*\n]{2,30}\*\*[:：]?)/gmu) ?? []).length;
}