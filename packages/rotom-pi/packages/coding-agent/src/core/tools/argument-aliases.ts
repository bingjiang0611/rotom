export function isArgumentObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Translate one unambiguous spelling without mutating the call or guessing which value to use. */
export function normalizeStringAlias(
	args: Record<string, unknown>,
	field: string,
	alias: string,
	label = field,
): Record<string, unknown> {
	if (!Object.hasOwn(args, alias)) return args;
	const { [alias]: value, ...rest } = args;
	if (Object.hasOwn(args, field) && args[field] !== value) {
		throw new Error(`Conflicting arguments: ${label} and ${alias}. Supply only ${label}.`);
	}
	// Do not let schema coercion turn an accidental number or boolean alias into a command or path.
	if (typeof value !== "string") {
		throw new Error(`Invalid argument ${label}: ${alias} must be a string.`);
	}
	return { ...rest, [field]: value };
}

export function prepareFilePath<T>(input: unknown): T {
	return (isArgumentObject(input) ? normalizeStringAlias(input, "path", "file_path") : input) as T;
}
