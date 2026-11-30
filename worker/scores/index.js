const BEST_SQL = "SELECT MAX(score) AS best FROM runner_scores";
const BEST_TTL_MS = 8000;
const bestByDatabase = new WeakMap();

async function readBest(db) {
	const cached = bestByDatabase.get(db);
	if (cached && Date.now() < cached.expires) return cached.best;

	// Each invocation owns its D1 operation. A disconnected reader must not hold
	// up another visitor. Later reads and writes can replace this cache entry.
	const entry = { expires: 0 };
	bestByDatabase.set(db, entry);
	const { best } = await db.prepare(BEST_SQL).first();
	entry.best = best;
	entry.expires = Date.now() + BEST_TTL_MS;
	return best;
}
const RECEIPT_SQL = `SELECT score, is_record, (SELECT MAX(score) FROM runner_scores) AS best
	FROM runner_scores WHERE run_id = ?`;
const INSERT_RUN_SQL = `
	INSERT INTO runner_scores (run_id, score, is_record)
	VALUES (?1, ?2, NOT EXISTS (SELECT 1 FROM runner_scores WHERE score > ?2))
	ON CONFLICT(run_id) DO NOTHING
`;
const MAX_BODY_BYTES = 512;
const TICKET_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();
// The game awards 10 points/s plus 25 per pickup, with at least 1.18s between obstacles.
// Allow for network latency at start, frame rounding, and future minor tuning.
const MAX_POINTS_PER_SECOND = 45;
const START_ALLOWANCE = 125;
const postCounts = { start: new Map(), finish: new Map() };
let rateMinute = -1;
const postTotal = { start: 0, finish: 0 };

function retryAfter(request, now, stage) {
	const minute = Math.floor(now / 60_000);
	if (minute !== rateMinute) {
		postCounts.start.clear();
		postCounts.finish.clear();
		postTotal.start = postTotal.finish = 0;
		rateMinute = minute;
	}
	const peer = request.cf && request.headers.get("CF-Connecting-IP");
	const counts = postCounts[stage];
	let bucket = peer && peer.length <= 45 ? peer : "unknown";
	if (!counts.has(bucket) && counts.size >= 1024) bucket = "unknown";
	const count = counts.get(bucket) || 0;
	// A backlog of finishes and a burst of new starts need independent budgets.
	if (count >= 60 || postTotal[stage] >= 1200) return 60 - (Math.floor(now / 1000) % 60);
	counts.set(bucket, count + 1);
	postTotal[stage]++;
	return 0;
}

async function signingKey(env) {
	if (typeof env.RUNNER_SIGNING_KEY !== "string" || env.RUNNER_SIGNING_KEY.length < 32) {
		throw new Error("Signing unavailable");
	}
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(env.RUNNER_SIGNING_KEY),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

function signedData(runId, start) {
	return encoder.encode(`runner/start/v1:${runId}:${start}`);
}

async function startRun(env, runId, now) {
	const signature = await crypto.subtle.sign("HMAC", await signingKey(env), signedData(runId, now));
	const bytes = new Uint8Array(signature);
	const mac = btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
	return { ticket: `${now}.${mac}`, expiresAt: new Date(now + TICKET_LIFETIME).toISOString() };
}

async function ticketError(env, run, now) {
	if (run.ticket === undefined) return { error: "unverified_run", status: 422 };
	const parts = typeof run.ticket === "string" && /^(\d{13})\.([\w-]{43})$/.exec(run.ticket);
	if (!parts) return { error: "invalid_ticket", status: 403 };
	const start = Number(parts[1]);
	const mac = Uint8Array.from(atob(parts[2].replaceAll("-", "+").replaceAll("_", "/") + "="), (c) =>
		c.charCodeAt(0),
	);
	const valid = await crypto.subtle.verify(
		"HMAC",
		await signingKey(env),
		mac,
		signedData(run.runId, start),
	);
	if (!valid || start > now + 5000) return { error: "invalid_ticket", status: 403 };
	if (now - start >= TICKET_LIFETIME) return { error: "ticket_expired", status: 410 };
	if (run.score > (Math.max(0, now - start) / 1000) * MAX_POINTS_PER_SECOND + START_ALLOWANCE) {
		return { error: "score_out_of_range", status: 422 };
	}
	return null;
}
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ORIGINS = new Set([
	"https://ying123ww.github.io",
	"http://localhost:4321",
	"http://127.0.0.1:4321",
]);

async function readRun(request, starting) {
	if (
		request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
	) {
		return { error: "expected_json", status: 415 };
	}
	if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
		return { error: "payload_too_large", status: 413 };
	}
	const reader = request.body?.getReader();
	if (!reader) return { error: "invalid_run", status: 400 };
	const bytes = new Uint8Array(MAX_BODY_BYTES);
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (size + chunk.value.length > MAX_BODY_BYTES) {
				await reader.cancel();
				return { error: "payload_too_large", status: 413 };
			}
			bytes.set(chunk.value, size);
			size += chunk.value.length;
		}
		const run = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
		if (run && typeof run.runId === "string" && RUN_ID.test(run.runId)) {
			const runId = run.runId.toLowerCase();
			if (starting) return { runId };
			if (Number.isInteger(run.score) && run.score >= 0 && run.score <= 2147483647) {
				return { runId, score: run.score, ticket: run.ticket };
			}
		}
	} catch {
		return { error: "invalid_run", status: 400 };
	} finally {
		reader.releaseLock();
	}
	return { error: "invalid_run", status: 400 };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const origin = request.headers.get("origin");
		const headers = new Headers({
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			Vary: "Origin",
		});
		const json = (body, status = 200) => Response.json(body, { headers, status });
		const starting = url.pathname === "/runs/start";
		if (!starting && url.pathname !== "/scores") return json({ error: "not_found" }, 404);
		if (origin) {
			if (origin !== url.origin && !ALLOWED_ORIGINS.has(origin)) {
				return json({ error: "origin_not_allowed" }, 403);
			}
			headers.set("Access-Control-Allow-Origin", origin);
			headers.set("Access-Control-Expose-Headers", "Retry-After");
		}
		const methods = starting ? "POST, OPTIONS" : "GET, POST, OPTIONS";
		if (request.method === "OPTIONS") {
			headers.set("Access-Control-Allow-Methods", methods);
			headers.set("Access-Control-Allow-Headers", "Content-Type");
			headers.set("Access-Control-Max-Age", "3600");
			return new Response(null, { status: 204, headers });
		}
		if (request.method !== "POST" && (starting || request.method !== "GET")) {
			headers.set("Allow", methods);
			return json({ error: "method_not_allowed" }, 405);
		}
		try {
			if (request.method === "GET") {
				return json({ best: await readBest(env.DB) });
			}
			const wait = retryAfter(request, Date.now(), starting ? "start" : "finish");
			if (wait) {
				headers.set("Retry-After", String(wait));
				return json({ error: "rate_limited" }, 429);
			}
			const run = await readRun(request, starting);
			if (run.error) return json({ error: run.error }, run.status);
			const now = Date.now();
			if (starting) return json(await startRun(env, run.runId, now));
			const denied = await ticketError(env, run, now);
			let receipt;
			if (denied) {
				receipt = await env.DB.prepare(RECEIPT_SQL).bind(run.runId).first();
				if (!receipt) return json({ error: denied.error }, denied.status);
			} else {
				const [, stored] = await env.DB.batch([
					env.DB.prepare(INSERT_RUN_SQL).bind(run.runId, run.score),
					env.DB.prepare(RECEIPT_SQL).bind(run.runId),
				]);
				receipt = stored.results[0];
			}
			if (receipt.score !== run.score) return json({ error: "run_id_conflict" }, 409);
			// A read started before this commit can only update its detached cache entry.
			bestByDatabase.delete(env.DB);
			return json({ best: receipt.best, isRecord: receipt.is_record === 1 });
		} catch {
			return json({ error: "scores_unavailable" }, 503);
		}
	},
};
