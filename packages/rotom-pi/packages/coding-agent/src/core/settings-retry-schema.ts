import { Type } from "typebox";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";

export const ProviderRetrySettingsSchema = Type.Object({
	timeoutMs: Type.Optional(Type.Number({ description: "SDK or provider request timeout in milliseconds." })),
	maxRetries: Type.Optional(Type.Number({ description: "SDK or provider retry attempts." })),
	maxRetryDelayMs: Type.Optional(
		Type.Number({
			description: "Maximum server-requested delay before failing.",
			default: SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		}),
	),
});

export const RetrySettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.retry.enabled })),
	maxRetries: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxRetries })),
	maxConnectionRetries: Type.Optional(
		Type.Number({
			description:
				"Maximum connection-failure retries; 0 means unlimited. Defaults to unlimited in the TUI and maxHeadlessConnectionRetries in headless modes.",
		}),
	),
	maxHeadlessConnectionRetries: Type.Optional(
		Type.Number({
			description: "Maximum connection-failure retries in headless modes; 0 means unlimited.",
			default: SETTINGS_DEFAULTS.retry.maxHeadlessConnectionRetries,
		}),
	),
	baseDelayMs: Type.Optional(
		Type.Number({
			description: "Exponential backoff base delay in milliseconds: 2s, 4s, 8s.",
			default: SETTINGS_DEFAULTS.retry.baseDelayMs,
		}),
	),
	maxAgentDelayMs: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxAgentDelayMs })),
	provider: Type.Optional(ProviderRetrySettingsSchema),
	maxDelayMs: Type.Optional(
		Type.Number({
			description: "Legacy retry delay setting. Use provider.maxRetryDelayMs instead.",
			deprecated: true,
		}),
	),
});
