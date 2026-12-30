import { SUMMARY_SOURCE_RULES } from "./utils.ts";

export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Contract Anchors
- Goal: [one-line current goal]
- Active Constraints: [standing user constraints; "(none)" if none]
- Modified Files: [comma-separated changed paths; "(none)" if none]
- Current Blocker / Next Action: [the single most important blocker or next step]

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.

${SUMMARY_SOURCE_RULES}`;

export const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- REWRITE the summary as the current state of the work, not as a log that only grows
- KEEP the goals, user constraints and preferences, open work, blockers, unresolved errors, and decisions that still apply
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- CONDENSE "Done": one short line per completed outcome; merge related items; keep commit hashes, versions, and changed file paths, but drop step-by-step detail that later work does not need
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages that open work or later steps depend on
- REMOVE details that are superseded or no longer relevant
- FILL Contract Anchors every time with the current Goal, Active Constraints, Modified Files, and Current Blocker / Next Action
- Keep the summary concise and about as long as the previous one unless new open work needs more; trim stale narrative instead of growing

Use this EXACT format:

## Contract Anchors
- Goal: [current goal]
- Active Constraints: [standing constraints still in force]
- Modified Files: [comma-separated changed paths, or "(none)"]
- Current Blocker / Next Action: [single most important blocker or next step]

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (keep decisions that still apply, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.

${SUMMARY_SOURCE_RULES}`;

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

export const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.

${SUMMARY_SOURCE_RULES}`;

export const HANDOFF_INSTRUCTIONS = `Cite only supplied trailing [[S<number>]] labels inline for current constraints, rejected options, decisions, failures and writes. Mark condensed evidence with [[O<number>]] using the same source number. Explain why and when to retrieve it. Never invent an address or reproduce older excerpt/index sections.
Later corrections and cancellations take precedence. Keep pending or unknown writes explicit: a call alone does not confirm success. Before repeating a write, retrying an error or reversing a decision, verify the original evidence and current state.`;
