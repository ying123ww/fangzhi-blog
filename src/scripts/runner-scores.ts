import { isRunnerRecord, isRunnerScore, type RunnerRecord } from "@/utils/runnerRecord";

const LOCAL_SCORES_URL = "http://127.0.0.1:8787/scores";
const POLL_MS = 30_000;
const SNAPSHOT_POLL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Run = { runId: string; score: number };
type ScoresResult = { best: number | null; isRecord: boolean } | "conflict";

function getScoresUrl(localPreview: boolean): string | undefined {
	if (localPreview) return LOCAL_SCORES_URL;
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
		if (result.best !== null && !isRunnerScore(result.best)) throw new Error("Invalid best score");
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
	const localPreview = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
	const url = getScoresUrl(localPreview);
	const syncOutput = root.querySelector<HTMLElement>("[data-runner-sync]");
	const snapshotUrl = localPreview ? undefined : bestOutput.dataset.snapshotUrl;
	const initialText = bestOutput.textContent?.trim() ?? "";
	const embedded = {
		best: initialText === "—" ? null : Number(initialText),
		checkedAt: bestOutput.dataset.checkedAt,
	};
	let confirmed: RunnerRecord | undefined = !localPreview && isRunnerRecord(embedded) ? embedded : undefined;
	if (localPreview) {
		const label = root.querySelector("[data-runner-best-label]");
		if (label) label.textContent = "本地最高";
		bestOutput.textContent = "—";
		bestOutput.removeAttribute("title");
	}

	const storagePrefix = `fangzhi-runner-pending:${encodeURIComponent(url ?? "")}:`;
	const memory = new Map<string, number>();
	const acknowledged = new Set<string>();
	let liveBest: number | null | undefined;
	let lastSnapshotCheck = -Infinity;
	let reading = false;
	let sending = false;
	let rejected = false;
	let networkError = !url;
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
				if (isRunnerScore(score)) pending.set(runId, score);
			}
		} catch {
			// Continue with the in-memory queue if browser storage is blocked.
		}
		return pending;
	}

	function writeStatus() {
		if (!syncOutput) return;
		const count = pendingRuns().size;
		const queueMessage = count > 0
			? `${count} 局得分待同步。`
			: rejected ? "有一局得分未同步。" : "";
		let connectionMessage = "";
		if (networkError) {
			if (!localPreview && confirmed) {
				const when = new Date(confirmed.checkedAt).toLocaleString("zh-CN", { hour12: false });
				connectionMessage = `实时成绩暂未连通。上次核实全站纪录的时间为 ${when}。`;
			} else {
				connectionMessage = localPreview ? "本地计分服务暂未连通。" : "全站纪录暂时无法读取。";
			}
		}
		const message = queueMessage + connectionMessage;
		if (syncOutput.textContent !== message) syncOutput.textContent = message;
	}

	function setNetworkStatus(request: number, failed: boolean) {
		if (request < latestStatusSequence) return;
		latestStatusSequence = request;
		networkError = failed;
	}

	function showBest(value: number | null) {
		if (liveBest != null && (value === null || value < liveBest)) return;
		liveBest = value;
		confirmed = { best: value, checkedAt: new Date().toISOString() };
		bestOutput.textContent = value === null ? "—" : String(value);
		bestOutput.removeAttribute("title");
	}

	async function refreshSnapshot() {
		if (!snapshotUrl || Date.now() - lastSnapshotCheck < SNAPSHOT_POLL_MS) return;
		lastSnapshotCheck = Date.now();
		try {
			const response = await fetch(snapshotUrl, { cache: "no-cache", mode: "same-origin" });
			if (!response.ok) return;
			const snapshot: unknown = await response.json();
			if (!networkError || !isRunnerRecord(snapshot)) return;
			if (confirmed && Date.parse(snapshot.checkedAt) <= Date.parse(confirmed.checkedAt)) return;
			if (liveBest != null && (snapshot.best === null || snapshot.best < liveBest)) return;
			confirmed = snapshot;
			bestOutput.textContent = snapshot.best === null ? "—" : String(snapshot.best);
			bestOutput.title = `纪录核实于 ${snapshot.checkedAt}`;
			writeStatus();
		} catch {
			// The homepage already contains the most recent record from its build.
		}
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
		if (!url) {
			void refreshSnapshot();
			return;
		}
		reading = true;
		const request = ++sequence;
		try {
			const result = await requestScores(url!);
			if (result !== "conflict") showBest(result.best);
			setNetworkStatus(request, false);
		} catch {
			setNetworkStatus(request, true);
			void refreshSnapshot();
		} finally {
			reading = false;
			writeStatus();
		}
	}

	async function flush() {
		if (!url || sending || navigator.onLine === false || document.hidden) return;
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
			if (!isRunnerScore(score)) return;
			if (!url) {
				rejected = true;
				writeStatus();
				return;
			}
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
