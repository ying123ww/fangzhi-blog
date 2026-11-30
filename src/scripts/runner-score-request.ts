const REQUEST_TIMEOUT_MS = 8_000;
const RETRY_MS = 30_000;

export class RunnerHttpError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	readonly retryAfter: number;
	readonly hasRetryAfter: boolean;

	constructor(status: number, code: string | undefined, retryAfterHeader: string | null) {
		super("Runner request failed");
		this.status = status;
		this.code = code;
		this.retryAfter = retryDelay(retryAfterHeader);
		this.hasRetryAfter = retryAfterHeader !== null;
	}
}

function retryDelay(value: string | null): number {
	if (value) {
		const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
		if (Number.isFinite(ms)) return Math.max(1000, ms);
	}
	return RETRY_MS;
}

export async function requestRunnerJson(
	url: string,
	payload?: object,
	{
		sameOrigin = false,
		timeoutMs = REQUEST_TIMEOUT_MS,
	}: { sameOrigin?: boolean; timeoutMs?: number } = {},
): Promise<unknown> {
	const controller = typeof AbortController === "function" ? new AbortController() : undefined;
	let timer: number | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = window.setTimeout(() => {
			controller?.abort();
			reject(new Error("Runner request timed out"));
		}, timeoutMs);
	});
	const request = async () => {
		const response = await fetch(url, {
			cache: "no-store",
			credentials: "omit",
			referrerPolicy: "no-referrer",
			...(sameOrigin ? { mode: "same-origin" as const } : {}),
			...(controller ? { signal: controller.signal } : {}),
			...(payload
				? {
						method: "POST",
						redirect: "error" as const,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(payload),
					}
				: {}),
		});

		const contentType = response.headers
			.get("content-type")
			?.split(";", 1)[0]
			?.trim()
			.toLowerCase();
		const json: unknown =
			contentType === "application/json" ? await response.json().catch(() => undefined) : undefined;
		if (!response.ok) {
			const code =
				json && typeof json === "object" && "error" in json && typeof json.error === "string"
					? json.error
					: undefined;
			throw new RunnerHttpError(response.status, code, response.headers.get("Retry-After"));
		}
		return json;
	};
	try {
		return await Promise.race([request(), deadline]);
	} finally {
		window.clearTimeout(timer);
	}
}
