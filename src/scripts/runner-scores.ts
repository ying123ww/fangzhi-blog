import { RunnerHttpError, requestRunnerJson } from "@/scripts/runner-score-request";
import { isRunnerRecord, isRunnerScore, type RunnerRecord } from "@/utils/runnerRecord";

const LOCAL_SCORES_URL = "http://127.0.0.1:8787/scores";
const POLL_MS = 5 * 60_000;
const MIN_READ_INTERVAL_MS = 60_000;
const RETRY_MS = 30_000;
const EARLY_TICKET_WINDOW_MS = 2_000;
const FAST_FAILURE_MS = 750;
const EARLY_TICKET_RETRY_DELAY_MS = 300;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_RUN_ID = { reason: "此浏览器未能生成本局的计分标识。" };

type Run = { runId: string; score: number; ticket?: string };
type TicketResult = { ticket: string } | { reason: string };
type OpenRun = {
	runId: string | undefined;
	ticket: Promise<TicketResult>;
	result: TicketResult | undefined;
};
type Settlement = {
	runId: string | undefined;
	score: number;
	localSaved: boolean;
	localReason?: string;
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

function permanentFailureReason(error: unknown): string | undefined {
	if (!(error instanceof RunnerHttpError)) return;
	if (error.status === 403 && error.code === "invalid_ticket") return "开局计分凭据未通过核验。";
	if (error.status === 409 && error.code === "run_id_conflict")
		return "服务器已收到同一局的其他分数。";
	if (error.status === 410 && error.code === "ticket_expired") return "开局计分凭据已过期。";
	if (error.status === 422 && error.code === "unverified_run") return "这局缺少开局计分凭据。";
	if (error.status === 422 && error.code === "score_out_of_range")
		return "这局得分未通过用时核验。";
	return undefined;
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
	let readUnavailable = !url || navigator.onLine === false;
	let sequence = 0;
	let latestReadStatusSequence = 0;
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
		const pending = pendingRuns();
		const messages: string[] = [];
		if (activeRun) {
			const { result } = activeRun;
			if (!result) messages.push(localPreview ? "正在连接本地计分…" : "正在连接全站计分…");
			else if ("ticket" in result)
				messages.push(localPreview ? "本局可参与本地计分。" : "本局具备全站计分资格。");
			else messages.push(`本局仅在本机计分。${result.reason}`);
		}
		if (settlement?.state === "checking") messages.push("本局正在核实计分资格。");
		if (settlement?.state === "local") {
			const where = settlement.localSaved ? "仅记录在本机" : "仅保留在当前页面";
			messages.push(`本局得分 ${settlement.score} ${where}。`);
			if (settlement.localReason) messages.push(settlement.localReason);
		}
		if (pending.size > 0) {
			let highest = 0;
			let delayed = false;
			for (const run of pending.values()) {
				highest = Math.max(highest, run.score);
				delayed ||= runRetryAfter.has(run.runId);
			}
			const otherRun = activeRun?.result && "reason" in activeRun.result;
			const separate = settlement?.state === "local" || otherRun ? "另有 " : "";
			messages.push(`${separate}${pending.size} 局得分待确认（最高 ${highest}）。`);
			if (navigator.onLine === false) messages.push("联网后将自动重试。");
			else if (Date.now() < writeNotBefore)
				messages.push("计分请求暂时达到频率上限，稍后自动重试。");
			else if (delayed) messages.push("提交暂未连通，稍后自动重试。");
		}
		if (restoredLocal && settlement?.state !== "local")
			messages.push("有未获确认的成绩已归为本机记录。");
		if (readUnavailable) {
			if (!localPreview && confirmed) {
				const when = new Date(confirmed.checkedAt).toLocaleString("zh-CN", { hour12: false });
				messages.push(`全站纪录暂时无法实时读取。上次核实时间为 ${when}。`);
			} else {
				messages.push(localPreview ? "本地纪录暂时无法读取。" : "全站纪录暂时无法读取。");
			}
		}
		const message = messages.join("");
		if (syncOutput.textContent !== message) syncOutput.textContent = message;
	}

	function setReadStatus(request: number, failed: boolean) {
		if (request < latestReadStatusSequence) return;
		latestReadStatusSequence = request;
		readUnavailable = failed;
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
			const snapshot = await requestRunnerJson(snapshotUrl, undefined, { sameOrigin: true });
			if (!readUnavailable || !isRunnerRecord(snapshot)) return;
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
		if (navigator.onLine === false) return;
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
			setReadStatus(request, false);
		} catch (error) {
			if (error instanceof RunnerHttpError && error.status === 429) {
				readNotBefore = Date.now() + error.retryAfter;
			}
			setReadStatus(request, true);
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
					setReadStatus(request, false);
					clearRun(run.runId);
					clearLocal(run.runId);
					showBest(result.best);
					if (settlement?.runId === run.runId) {
						settlement.state = "confirmed";
						if (result.isRecord) onRecord(run.runId);
					}
				} catch (error) {
					const reason = permanentFailureReason(error);
					if (reason) {
						const saved = saveLocal(run.runId, run.score);
						if (saved) clearRun(run.runId);
						else {
							// Preserve the stored entry if the browser cannot make a local copy.
							memory.delete(run.runId);
							runRetryAfter.delete(run.runId);
							acknowledged.add(run.runId);
						}
						if (settlement?.runId === run.runId) {
							settlement.state = "local";
							settlement.localSaved ||= saved;
							settlement.localReason = reason;
						} else {
							restoredLocal ||= saved;
						}
						continue;
					}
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

	async function issueTicket(runId: string, isActive: () => boolean): Promise<TicketResult> {
		if (!startUrl) return { reason: "此页面未连接计分服务。" };
		if (navigator.onLine === false) return { reason: "开局时浏览器处于离线状态。" };
		const rateLimited = { reason: "开局时计分请求暂时达到频率上限。" };
		if (Date.now() < writeNotBefore) return rateLimited;
		const startedAt = performance.now();
		let retryTimeLeft: number | undefined;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const options = retryTimeLeft === undefined ? undefined : { timeoutMs: retryTimeLeft };
				const value = await requestRunnerJson(startUrl, { runId }, options);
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
					return { ticket: value.ticket };
				break;
			} catch (error) {
				if (error instanceof RunnerHttpError && error.status === 429) {
					deferWrites(error.retryAfter);
					return rateLimited;
				}
				if (
					attempt !== 0 ||
					!(error instanceof RunnerHttpError) ||
					error.hasRetryAfter ||
					![502, 503, 504].includes(error.status) ||
					performance.now() - startedAt > FAST_FAILURE_MS ||
					!isActive() ||
					!canSync()
				)
					break;
				await new Promise<void>((resolve) =>
					window.setTimeout(resolve, EARLY_TICKET_RETRY_DELAY_MS),
				);
				retryTimeLeft = EARLY_TICKET_WINDOW_MS - (performance.now() - startedAt);
				if (retryTimeLeft <= 0 || !isActive() || !canSync()) break;
				if (Date.now() < writeNotBefore) return rateLimited;
			}
		}
		return { reason: "开局时未取得全站计分凭据。" };
	}

	function syncWhenVisible() {
		if (document.hidden) return;
		void refresh();
		void flush();
	}

	window.setInterval(syncWhenVisible, POLL_MS);
	window.addEventListener("focus", syncWhenVisible);
	window.addEventListener("offline", () => {
		setReadStatus(++sequence, true);
		writeStatus();
	});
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
			settlement = undefined;
			restoredLocal = false;
			let runId: string | undefined;
			try {
				runId = crypto.randomUUID();
			} catch {
				// A browser without random UUID support keeps this run local.
			}
			const run: OpenRun = {
				runId,
				ticket: runId ? issueTicket(runId, () => activeRun === run) : Promise.resolve(NO_RUN_ID),
				result: runId ? undefined : NO_RUN_ID,
			};
			activeRun = run;
			writeStatus();
			void run.ticket.then((result) => {
				run.result = result;
				if (activeRun === run) writeStatus();
			});
		},
		submit(score) {
			if (!isRunnerScore(score)) return;
			const run = activeRun;
			const runId = run?.runId;
			activeRun = undefined;
			const current: Settlement = {
				runId,
				score,
				localSaved: saveLocal(runId, score),
				state: runId ? "checking" : "local",
			};
			settlement = current;
			if (!run || !runId) {
				current.localReason = NO_RUN_ID.reason;
				writeStatus();
				return;
			}
			const finish = (result: TicketResult) => {
				if ("reason" in result) {
					current.state = "local";
					current.localReason = result.reason;
					writeStatus();
					return;
				}
				const { ticket } = result;
				const pending: Run = { runId, score, ticket };
				memory.set(runId, pending);
				try {
					localStorage.setItem(pendingPrefix + runId, JSON.stringify({ score, ticket }));
				} catch {
					// The in-memory entry remains available for this tab to retry.
				}
				current.state = "queued";
				writeStatus();
				void flush();
			};
			if (run.result) finish(run.result);
			else {
				writeStatus();
				void run.ticket.then(finish);
			}
			return runId;
		},
	};
}
