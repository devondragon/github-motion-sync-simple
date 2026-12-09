// Catch variables are `unknown`. These read a message and stack from whatever was thrown.

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function errorStack(error: unknown): string | undefined {
	return error instanceof Error ? error.stack : undefined;
}
