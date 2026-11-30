const LOCAL_SCORES_URL = "http://127.0.0.1:8787/scores";
const POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_SCORE = 2_147_483_647;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Run = { runId: string; score: number };
type ScoresResult = { best: number | null; isRecord: boolean } | "conflict";

function isScore(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SCORE;
}

function getScoresUrl(): string | undefined {
	if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
		return LOCAL_SCORES_URL;
	}
	try {
		const url = new URL(import.meta.env.PUBLIC_RUNNER_SCORES_URL);
		if (url.protocol !== "https:" || url.username || url.password) return;
		if (url.pathname === "/") url.pathname = "/scores";
		return url.href;
	} catch {
		return;
	}
}

async function requestScores(url: string, run?: Run): Promise<ScoresResult> {
	const controller = new AbortController();
	const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const options: RequestInit = {
			cache: "no-store",
			credentials: "omit",
			referrerPolicy: "no-referrer",
			signal: controller.signal,
		};
		if (run) {
			options.method = "POST";
			options.headers = { "Content-Type": "application/json" };
			options.body = JSON.stringify(run);
		}

		const response = await fetch(url, options);
		if (run && response.status === 409) return "conflict";
		if (!response.ok) throw new Error("Score request failed");

		const result: unknown = await response.json();
		if (!result || typeof result !== "object" || !("best" in result)) {
			throw new Error("Invalid score response");
		}
		if (result.best !== null && !isScore(result.best)) throw new Error("Invalid best score");
		return { best: result.best, isRecord: "isRecord" in result && result.isRecord === true };
	} finally {
		window.clearTimeout(timeout);
	}
}

export function mountRunnerScores(
	root: HTMLElement,
	bestOutput: HTMLElement,
	onRecord: (runId: string) => void,
): { submit(score: number): string | undefined } {
	const url = getScoresUrl();
	const syncOutput = root.querySelector<HTMLElement>("[data-runner-sync]");
	bestOutput.textContent = "—";
	if (!url) {
		return {
			submit() {
				if (syncOutput) syncOutput.textContent = "本局得分暂无法同步。";
				return undefined;
			},
		};
	}

	const storagePrefix = `fangzhi-runner-pending:${encodeURIComponent(url)}:`;
	const memory = new Map<string, number>();
	const acknowledged = new Set<string>();
	let best: number | null = null;
	let reading = false;
	let sending = false;
	let rejected = false;
	let networkError = false;
	let sequence = 0;
	let latestStatusSequence = 0;
	let lastSubmittedId: string | undefined;

	function pendingRuns(): Map<string, number> {
		const pending = new Map(memory);
		try {
			for (let index = 0; index < localStorage.length; index++) {
				const key = localStorage.key(index);
				if (!key?.startsWith(storagePrefix)) continue;
				const runId = key.slice(storagePrefix.length);
				if (!RUN_ID.test(runId) || acknowledged.has(runId)) continue;
				const raw = localStorage.getItem(key);
				if (raw === null || !/^\d+$/.test(raw)) continue;
				const score = Number(raw);
				if (isScore(score)) pending.set(runId, score);
			}
		} catch {
			// Continue with the in-memory queue if browser storage is blocked.
		}
		return pending;
	}

	function writeStatus() {
		if (!syncOutput) return;
		const count = pendingRuns().size;
		const message = count > 0
			? `${count} 局得分待同步。`
			: rejected
				? "有一局得分未同步。"
				: networkError
					? "暂无法获取全站纪录。"
					: "";
		if (syncOutput.textContent !== message) syncOutput.textContent = message;
	}

	function setNetworkStatus(request: number, failed: boolean) {
		if (request < latestStatusSequence) return;
		latestStatusSequence = request;
		networkError = failed;
	}

	function showBest(value: number | null) {
		if (value === null || (best !== null && value <= best)) return;
		best = value;
		bestOutput.textContent = String(value);
	}

	function clearRun(runId: string) {
		memory.delete(runId);
		try {
			localStorage.removeItem(storagePrefix + runId);
		} catch {
			acknowledged.add(runId);
		}
	}

	async function refresh() {
		if (reading) return;
		reading = true;
		const request = ++sequence;
		try {
			const result = await requestScores(url!);
			if (result !== "conflict") showBest(result.best);
			setNetworkStatus(request, false);
		} catch {
			setNetworkStatus(request, true);
		} finally {
			reading = false;
			writeStatus();
		}
	}

	async function flush() {
		if (sending || navigator.onLine === false || document.hidden) return;
		sending = true;
		try {
			for (;;) {
				const next = pendingRuns().entries().next();
				if (next.done) break;
				const [runId, score] = next.value;
				const request = ++sequence;
				try {
					const result = await requestScores(url!, { runId, score });
					setNetworkStatus(request, false);
					clearRun(runId);
					rejected = result === "conflict";
					if (result !== "conflict") {
						showBest(result.best);
						if (result.isRecord && runId === lastSubmittedId) onRecord(runId);
					}
				} catch {
					setNetworkStatus(request, true);
					break;
				}
			}
		} finally {
			sending = false;
			writeStatus();
		}
	}

	function syncWhenVisible() {
		if (document.hidden) return;
		void refresh();
		void flush();
	}

	window.setInterval(syncWhenVisible, POLL_MS);
	window.addEventListener("focus", syncWhenVisible);
	window.addEventListener("online", syncWhenVisible);
	document.addEventListener("visibilitychange", syncWhenVisible);
	window.addEventListener("storage", (event) => {
		if (!event.key?.startsWith(storagePrefix)) return;
		const runId = event.key.slice(storagePrefix.length);
		// If another tab synced our latest run, fetch its receipt before dropping it.
		if (event.newValue === null && runId !== lastSubmittedId) memory.delete(runId);
		writeStatus();
		if (event.newValue !== null || memory.has(runId)) void flush();
	});

	writeStatus();
	void refresh();
	void flush();

	return {
		submit(score) {
			if (!isScore(score)) return;
			let runId: string;
			try {
				runId = crypto.randomUUID();
			} catch {
				rejected = true;
				writeStatus();
				return;
			}
			lastSubmittedId = runId;
			memory.set(runId, score);
			try {
				localStorage.setItem(storagePrefix + runId, String(score));
			} catch {
				// The in-memory entry remains available for this tab to retry.
			}
			writeStatus();
			queueMicrotask(() => void flush());
			return runId;
		},
	};
}
