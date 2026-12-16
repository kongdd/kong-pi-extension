export interface SdkControlData {
	status: string;
	n?: number;
	agent?: string;
	task?: string;
	action?: string;
	elapsed?: string;
	turns?: number;
	contextPercent?: number;
	answer?: string;
}

type Result = SdkControlData | undefined;

export function startSdkControl(
	session: string,
	parent: string,
	handle: (request: { action: "status" | "cancel"; id: string }) => Result | Promise<Result>,
): Promise<{ close(): Promise<void> }>;
