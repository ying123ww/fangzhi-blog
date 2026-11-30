export function isRunnerScore(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
	);
}

export type RunnerRecord = { best: number | null; checkedAt: string };

export function isRunnerRecord(value: unknown): value is RunnerRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		"best" in value &&
		(value.best === null || isRunnerScore(value.best)) &&
		"checkedAt" in value &&
		typeof value.checkedAt === "string" &&
		Number.isFinite(Date.parse(value.checkedAt))
	);
}
