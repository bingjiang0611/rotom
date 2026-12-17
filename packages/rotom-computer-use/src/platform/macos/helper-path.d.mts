export interface MacosHelperPathOptions {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	systemHelperAppPath?: string;
	fileExists?: (filePath: string) => boolean;
	directoryIsWritable?: (directoryPath: string) => boolean;
}

export function resolveMacosHelperAppPath(options?: MacosHelperPathOptions): string;
export function resolveMacosHelperSocketPath(options?: Pick<MacosHelperPathOptions, "env" | "homeDir">): string;
export const HELPER_DISPLAY_NAME: string;
export const HELPER_ICON_NAME: string;
