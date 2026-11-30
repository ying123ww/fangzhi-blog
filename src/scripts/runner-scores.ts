import { RunnerHttpError, requestRunnerJson } from "@/scripts/runner-score-request";
import { isRunnerRecord, isRunnerScore, type RunnerRecord } from "@/utils/runnerRecord";

const LOCAL_SCORES_URL = "http://127.0.0.1:8787/scores";
const POLL_MS = 5 * 60_000;
const MIN_READ_INTERVAL_MS = 60_000;
const RETRY_MS = 30_000;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Run = { runId: string; score: number; ticket?: string };
type OpenRun = { runId: string; ticket: Promise<string | undefined> };
type Settlement = {
	runId: string | undefined;
	score: number;
	localSaved: boolean;
	state: "checking" | "queued" | "local" | "confirmed";
};
type ScoresResult = { best: number | null; isRecord: boolean };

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

function readScores(value: unknown): ScoresResult {
	if (
		!value ||
		typeof value !== "object" ||
		!("best" in value) ||
		(value.best !== null && !isRunnerScore(value.best))
	) {
		throw new Error("Invalid score response");
	}
	return { best: value.best, isRecord: "isRecord" in value && value.isRecord === true };
}

function readStoredRun(runId: string, raw: string | null): Run | undefined {
	if (!RUN_ID.test(runId) || raw === null) return;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isRunnerScore(parsed)) return { runId, score: parsed };
		if (
			parsed &&
			typeof parsed === "object" &&
			"score" in parsed &&
			isRunnerScore(parsed.score) &&
			"ticket" in parsed &&
			typeof parsed.ticket === "string" &&
			parsed.ticket
		) {
			return { runId, score: parsed.score, ticket: parsed.ticket };
		}
	} catch {
		// Ignore invalid entries without blocking the queue.
	}
	return undefined;
}

function failedPermanently(error: unknown): boolean {
	if (!(error instanceof RunnerHttpError)) return false;
	return (
		(error.status === 403 && error.code === "invalid_ticket") ||
		(error.status === 409 && error.code === "run_id_conflict") ||
		(error.status === 410 && error.code === "ticket_expired") ||
		(error.status === 422 &&
			(error.code === "unverified_run" || error.code === "score_out_of_range"))
	);
}

function canSync(): boolean {
	return !document.hidden && navigator.onLine !== false;
}

export function mountRunnerScores(
	root: HTMLElement,
	bestOutput: HTMLElement,
	onRecord: (runId: string) => void,
): { start(): void; submit(score: number): string | undefined } {
	const localPreview = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
	const url = getScoresUrl(localPreview);
	const startUrl = url ? new URL("./runs/start", url).href : undefined;
	const syncOutput = root.querySelector<HTMLElement>("[data-runner-sync]");
	const snapshotUrl = localPreview ? undefined : bestOutput.dataset.snapshotUrl;
	const initialText = bestOutput.textContent?.trim() ?? "";
	const embedded = {
		best: initialText === "—" ? null : Number(initialText),
		checkedAt: bestOutput.dataset.checkedAt,
	};
	let confirmed: RunnerRecord | undefined =
		!localPreview && isRunnerRecord(embedded) ? embedded : undefined;
	if (localPreview) {
		const label = root.querySelector("[data-runner-best-label]");
		if (label) label.textContent = "本地最高";
		bestOutput.textContent = "—";
		bestOutput.removeAttribute("title");
	}

	const scope = encodeURIComponent(url ?? (localPreview ? LOCAL_SCORES_URL : "offline"));
	const pendingPrefix = `fangzhi-runner-pending:${scope}:`;
	const localPrefix = `fangzhi-runner-local:${scope}:`;
	const memory = new Map<string, Run>();
	const runRetryAfter = new Map<string, number>();
	const acknowledged = new Set<string>();
	let liveBest: number | null | undefined;
	let lastRead = Number.NEGATIVE_INFINITY;
	let lastSnapshotCheck = Number.NEGATIVE_INFINITY;
	let readNotBefore = 0;
	let writeNotBefore = 0;
	let retryTimer: number | undefined;
	let reading = false;
	let sending = false;
	let networkError = !url;
	let sequence = 0;
	let latestStatusSequence = 0;
	let activeRun: OpenRun | undefined;
	let settlement: Settlement | undefined;
	let restoredLocal = false;

	function pendingRuns(): Map<string, Run> {
		const pending = new Map(memory);
		try {
			for (let index = 0; index < localStorage.length; index++) {
				const key = localStorage.key(index);
				if (!key?.startsWith(pendingPrefix)) continue;
				const id = key.slice(pendingPrefix.length);
				if (acknowledged.has(id) || pending.has(id)) continue;
				const run = readStoredRun(id, localStorage.getItem(key));
				if (run) pending.set(id, run);
			}
		} catch {
			// Continue with the in-memory queue if browser storage is blocked.
		}
		return pending;
	}

	function writeStatus() {
		if (!syncOutput) return;
		const count = pendingRuns().size;
		const messages: string[] = [];
		if (settlement?.state === "checking") messages.push("本局正在核实计分资格。");
		if (settlement?.state === "local") {
			const where = settlement.localSaved ? "仅记录在本机" : "仅保留在当前页面";
			messages.push(`本局得分 ${settlement.score} ${where}。`);
		}
		if (count > 0) messages.push(`${count} 局得分待确认。`);
		if (restoredLocal && settlement?.state !== "local")
			messages.push("有未获确认的成绩已归为本机记录。");
		if (networkError) {
			if (!localPreview && confirmed) {
				const when = new Date(confirmed.checkedAt).toLocaleString("zh-CN", { hour12: false });
				messages.push(`实时成绩暂未连通。上次核实全站纪录的时间为 ${when}。`);
			} else {
				messages.push(localPreview ? "本地计分服务暂未连通。" : "全站纪录暂时无法读取。");
			}
		}
		const message = messages.join("");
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
		if (!snapshotUrl || Date.now() - lastSnapshotCheck < POLL_MS) return;
		lastSnapshotCheck = Date.now();
		try {
			const snapshot = await requestRunnerJson(snapshotUrl, undefined, true);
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

	function saveLocal(runId: string | undefined, score: number): boolean {
		try {
			localStorage.setItem(localPrefix + (runId ?? "latest"), String(score));
			return true;
		} catch {
			return false;
		}
	}

	function clearRun(runId: string) {
		memory.delete(runId);
		runRetryAfter.delete(runId);
		try {
			localStorage.removeItem(pendingPrefix + runId);
		} catch {
			acknowledged.add(runId);
		}
	}

	function clearLocal(runId: string) {
		try {
			localStorage.removeItem(localPrefix + runId);
		} catch {
			// An endpoint receipt still confirms the score when storage is blocked.
		}
	}

	async function refresh(force = false) {
		const now = Date.now();
		if (reading || now < readNotBefore || (!force && now - lastRead < MIN_READ_INTERVAL_MS)) return;
		lastRead = now;
		if (!url) {
			void refreshSnapshot();
			return;
		}
		reading = true;
		const request = ++sequence;
		try {
			const result = readScores(await requestRunnerJson(url));
			showBest(result.best);
			setNetworkStatus(request, false);
		} catch (error) {
			if (error instanceof RunnerHttpError && error.status === 429) {
				readNotBefore = Date.now() + error.retryAfter;
			}
			setNetworkStatus(request, true);
			void refreshSnapshot();
		} finally {
			reading = false;
			writeStatus();
		}
	}

	function scheduleRetry() {
		if (retryTimer !== undefined || !canSync()) return;
		const pending = pendingRuns();
		if (pending.size === 0) return;
		let readyAt = Number.POSITIVE_INFINITY;
		for (const run of pending.values()) {
			readyAt = Math.min(readyAt, Math.max(writeNotBefore, runRetryAfter.get(run.runId) ?? 0));
		}
		const wait = Math.max(1, readyAt - Date.now());
		retryTimer = window.setTimeout(
			() => {
				retryTimer = undefined;
				void flush();
			},
			Math.min(wait, 2_147_483_647),
		);
	}

	function deferWrites(delay: number) {
		writeNotBefore = Math.max(writeNotBefore, Date.now() + delay);
		scheduleRetry();
	}

	async function flush() {
		if (!url || sending || !canSync()) return;
		if (Date.now() < writeNotBefore) {
			scheduleRetry();
			return;
		}
		sending = true;
		try {
			while (canSync() && Date.now() >= writeNotBefore) {
				const now = Date.now();
				const run = [...pendingRuns().values()].find(
					({ runId }) => (runRetryAfter.get(runId) ?? 0) <= now,
				);
				if (!run) break;
				const request = ++sequence;
				try {
					const result = readScores(await requestRunnerJson(url, run));
					if (result.best === null) throw new Error("Missing accepted score");
					setNetworkStatus(request, false);
					clearRun(run.runId);
					clearLocal(run.runId);
					showBest(result.best);
					if (settlement?.runId === run.runId) {
						settlement.state = "confirmed";
						if (result.isRecord) onRecord(run.runId);
					}
				} catch (error) {
					if (failedPermanently(error)) {
						const saved = saveLocal(run.runId, run.score);
						clearRun(run.runId);
						if (settlement?.runId === run.runId) {
							settlement.state = "local";
							settlement.localSaved ||= saved;
						} else {
							restoredLocal ||= saved;
						}
						continue;
					}
					setNetworkStatus(request, true);
					if (error instanceof RunnerHttpError && error.status === 429) {
						deferWrites(error.retryAfter);
						break;
					}
					runRetryAfter.set(run.runId, Date.now() + RETRY_MS);
				}
			}
		} finally {
			sending = false;
			writeStatus();
			scheduleRetry();
		}
	}

	async function issueTicket(runId: string): Promise<string | undefined> {
		if (!startUrl || navigator.onLine === false || Date.now() < writeNotBefore) return;
		try {
			const value = await requestRunnerJson(startUrl, { runId });
			if (
				value &&
				typeof value === "object" &&
				"ticket" in value &&
				typeof value.ticket === "string" &&
				value.ticket &&
				"expiresAt" in value &&
				typeof value.expiresAt === "string" &&
				Number.isFinite(Date.parse(value.expiresAt))
			)
				return value.ticket;
		} catch (error) {
			if (error instanceof RunnerHttpError && error.status === 429) deferWrites(error.retryAfter);
			// The run continues with a local score when no ticket was issued.
		}
		return undefined;
	}

	function syncWhenVisible() {
		if (document.hidden) return;
		void refresh();
		void flush();
	}

	window.setInterval(syncWhenVisible, POLL_MS);
	window.addEventListener("focus", syncWhenVisible);
	window.addEventListener("online", () => {
		if (document.hidden) return;
		void refresh(true);
		void flush();
	});
	document.addEventListener("visibilitychange", syncWhenVisible);
	window.addEventListener("storage", (event) => {
		if (!event.key?.startsWith(pendingPrefix)) return;
		const runId = event.key.slice(pendingPrefix.length);
		// If another tab synced our latest run, fetch its signed receipt before dropping it.
		if (event.newValue === null && runId !== settlement?.runId) {
			memory.delete(runId);
			runRetryAfter.delete(runId);
		}
		writeStatus();
		if (event.newValue !== null || memory.has(runId)) void flush();
	});

	writeStatus();
	void refresh();
	void flush();

	return {
		start() {
			activeRun = undefined;
			settlement = undefined;
			restoredLocal = false;
			try {
				const runId = crypto.randomUUID();
				activeRun = { runId, ticket: issueTicket(runId) };
			} catch {
				// A browser without random UUID support keeps this run local.
			}
			writeStatus();
		},
		submit(score) {
			if (!isRunnerScore(score)) return;
			const run = activeRun;
			activeRun = undefined;
			const current: Settlement = {
				runId: run?.runId,
				score,
				localSaved: saveLocal(run?.runId, score),
				state: run ? "checking" : "local",
			};
			settlement = current;
			writeStatus();
			void run?.ticket.then((ticket) => {
				if (!ticket) {
					current.state = "local";
					writeStatus();
					return;
				}
				const pending: Run = { runId: run.runId, score, ticket };
				memory.set(run.runId, pending);
				try {
					localStorage.setItem(pendingPrefix + run.runId, JSON.stringify({ score, ticket }));
				} catch {
					// The in-memory entry remains available for this tab to retry.
				}
				current.state = "queued";
				writeStatus();
				void flush();
			});
			return run?.runId;
		},
	};
}
